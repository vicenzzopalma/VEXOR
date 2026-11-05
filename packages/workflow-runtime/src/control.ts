import { Prisma, PrismaClient } from '@prisma/client';
import {
  executionStatusLabels,
  isRetryableStatus,
  isStoppableStatus,
  validateWorkflow,
  type ExecutionControlErrorCode,
  type ExecutionStatus,
  type ExecutionTermination,
  type RetryMode,
  type RetryOption,
  type StoppableStatus,
  type Workflow,
} from '@eimax/workflow-schema';
import { validateConnections } from './index';

type Db = PrismaClient | Prisma.TransactionClient;

/** Recusa de parar ou repetir. A API traduz `code` em HTTP (404, 409 ou 400) e devolve `details`. */
export class ExecutionControlError extends Error {
  readonly name = 'ExecutionControlError';
  constructor(
    readonly code: ExecutionControlErrorCode | 'EXECUTION_NOT_FOUND' | 'RETRY_VALIDATION',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const executionNotFound = () => new ExecutionControlError('EXECUTION_NOT_FOUND', 'Execução não encontrada.');

const retryMessages = {
  viewer: 'Somente proprietário ou editor pode repetir execuções.',
  status: 'Só execuções que falharam ou quebraram podem ser repetidas.',
  succeeded: 'Esta execução já foi repetida com sucesso.',
  inProgress: 'Já existe uma repetição desta execução em andamento.',
  pointMissing:
    'Esta execução não guardou um ponto de retomada (terminou antes desta versão do VEXOR). Envie o lead de novo para processá-lo.',
  waitExpired: 'A espera venceu o prazo configurado; esta execução não pode ser repetida.',
  leadMissing: 'O lead desta execução não existe mais. Envie o lead de novo para processá-lo.',
  inactive: 'O fluxo está inativo. Só o proprietário pode ativá-lo; depois disso, repita a execução.',
  archived: 'O fluxo está arquivado. Restaure e ative o fluxo para repetir.',
  /** Mesma mensagem de `POST /workflows/:id/execute` quando a versão ou as conexões não servem. */
  validation: 'Execução não enfileirada. Verifique a versão publicada, os dados e as conexões do processo.',
} as const;

// ---------------------------------------------------------------------------------------------
// Parar
// ---------------------------------------------------------------------------------------------

export type StopActor = { membershipId: string | null; name: string };

/** O PostgreSQL recusou esperar a trava da linha (lock_timeout). */
function isLockTimeout(error: unknown) {
  if (!(error instanceof Error)) return false;
  const meta = (error as { meta?: { code?: unknown } }).meta;
  return meta?.code === '55P03' || /55P03|lock timeout/i.test(error.message);
}

/**
 * Para uma execução na fila, em andamento ou aguardando. Cada segmento roda numa única transação
 * (até 20 s): a parada trava a linha, espera o segmento em andamento gravar e decide pelo estado
 * que encontrar. Envios desta execução ainda não reservados na outbox são cancelados junto.
 */
export async function stopExecution(
  prisma: PrismaClient,
  params: { organizationId: string; executionId: string; by: StopActor; reason: 'manual' | 'bulk' },
) {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '25s'`;
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "Execution" WHERE "id"=${params.executionId}
            AND "organization_id"=${params.organizationId} FOR UPDATE`;
        if (!rows[0]) throw executionNotFound();
        const row = await tx.execution.findUniqueOrThrow({ where: { id: params.executionId } });
        if (row.status === 'CANCELED') return { execution: row, alreadyStopped: true, canceledDeliveries: 0 };
        if (!isStoppableStatus(row.status)) {
          const label = executionStatusLabels[row.status as ExecutionStatus].toLowerCase();
          throw new ExecutionControlError(
            'EXECUTION_NOT_STOPPABLE',
            `Esta execução já terminou (${label}). Só execuções na fila, em andamento ou aguardando podem ser paradas.`,
            { status: row.status },
          );
        }
        // Envios já reservados (PROCESSING) seguem o fluxo normal da outbox.
        const deliveries = await tx.notification.updateMany({
          where: {
            executionId: row.id,
            organizationId: params.organizationId,
            status: 'PENDING',
            providerMessageId: null,
          },
          data: { status: 'FAILED', errorCode: 'EXECUTION_CANCELED', deliveryToken: null },
        });
        await tx.executionCheckpoint.updateMany({
          where: { executionId: row.id, status: { in: ['WAITING', 'READY'] } },
          data: { status: 'CANCELED', recoveryError: 'CANCELED_BY_USER', revision: { increment: 1 } },
        });
        const now = new Date();
        const history = (Array.isArray(row.attemptHistory) ? row.attemptHistory : []) as Array<
          Record<string, unknown>
        >;
        const last = history.at(-1);
        const attemptHistory = history.map((item) =>
          item === last && item.status === 'RUNNING'
            ? {
                ...item,
                status: 'CANCELED',
                finishedAt: now.toISOString(),
                durationMs: now.getTime() - Date.parse(String(item.startedAt)),
                errorCode: 'CANCELED_BY_USER',
              }
            : item,
        );
        const termination: ExecutionTermination = {
          kind: 'canceled',
          at: now.toISOString(),
          reason: params.reason,
          previousStatus: row.status as StoppableStatus,
          by: params.by,
          canceledDeliveries: deliveries.count,
        };
        const execution = await tx.execution.update({
          where: { id: row.id },
          data: {
            status: 'CANCELED',
            finishedAt: now,
            ...(row.startedAt ? { durationMs: now.getTime() - row.startedAt.getTime() } : {}),
            leaseToken: null,
            leaseUntil: null,
            errorCode: 'CANCELED_BY_USER',
            termination: termination as unknown as Prisma.InputJsonValue,
            attemptHistory: attemptHistory as Prisma.InputJsonValue,
          },
        });
        return { execution, alreadyStopped: false, canceledDeliveries: deliveries.count };
      },
      // Um segmento pode segurar a linha por até 20 s; o padrão de 5 s do Prisma não basta.
      { timeout: 30000, maxWait: 5000 },
    );
  } catch (error) {
    if (isLockTimeout(error))
      throw new ExecutionControlError(
        'EXECUTION_BUSY',
        'A execução está gravando uma etapa agora. Tente parar de novo em alguns segundos.',
      );
    throw error;
  }
}

export type StopFilter = {
  organizationId: string;
  statuses: StoppableStatus[];
  projectId?: string;
  workflowId?: string;
  from?: string | Date;
  until?: string | Date;
};

/** Mesma semântica da busca: organização da sessão, projeto, fluxo e `createdAt` em [from, until). */
export function stopFilterWhere(filter: StopFilter): Prisma.ExecutionWhereInput {
  return {
    organizationId: filter.organizationId,
    status: { in: filter.statuses.filter(isStoppableStatus) },
    ...(filter.projectId ? { workflow: { projectId: filter.projectId } } : {}),
    ...(filter.workflowId ? { workflowId: filter.workflowId } : {}),
    ...(filter.from || filter.until
      ? {
          createdAt: {
            ...(filter.from ? { gte: new Date(filter.from) } : {}),
            ...(filter.until ? { lt: new Date(filter.until) } : {}),
          },
        }
      : {}),
  };
}

/** Para em lote, uma a uma e das mais antigas para as mais novas, até `limit` por chamada. */
export async function stopExecutions(
  prisma: PrismaClient,
  params: StopFilter & { by: StopActor; limit?: number },
) {
  const limit = Math.max(1, Math.min(params.limit ?? 200, 200));
  const rows = await prisma.execution.findMany({
    where: stopFilterWhere(params),
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit + 1,
    select: { id: true },
  });
  let stopped = 0;
  let notStopped = 0;
  let canceledDeliveries = 0;
  for (const row of rows.slice(0, limit)) {
    try {
      const result = await stopExecution(prisma, {
        organizationId: params.organizationId,
        executionId: row.id,
        by: params.by,
        reason: 'bulk',
      });
      if (result.alreadyStopped) notStopped++;
      else {
        stopped++;
        canceledDeliveries += result.canceledDeliveries;
      }
    } catch (error) {
      // Terminou no meio do caminho, sumiu ou ficou presa: conta e segue para a próxima.
      if (
        error instanceof ExecutionControlError &&
        ['EXECUTION_NOT_STOPPABLE', 'EXECUTION_BUSY', 'EXECUTION_NOT_FOUND'].includes(error.code)
      )
        notStopped++;
      else throw error;
    }
  }
  return { stopped, notStopped, canceledDeliveries, limitReached: rows.length > limit };
}

// ---------------------------------------------------------------------------------------------
// Repetir
// ---------------------------------------------------------------------------------------------

/** Campos da execução usados para decidir se ela pode ser repetida. */
export type RetryTarget = {
  id: string;
  organizationId: string;
  workflowId: string;
  status: string;
  versionId: string | null;
  leadId: string | null;
  failedNodeId: string | null;
  retrySuccessId: string | null;
  errorCode: string | null;
};
type RetryVersion = { id: string; number: number; snapshot: Workflow };

/** Recusas que valem para os dois modos, na ordem do contrato. `lock`: dentro da transação de repetir. */
async function commonRefusal(db: Db, target: RetryTarget, lock: boolean) {
  if (!isRetryableStatus(target.status))
    return new ExecutionControlError('RETRY_STATUS', retryMessages.status, { status: target.status });
  if (target.retrySuccessId)
    return new ExecutionControlError('RETRY_ALREADY_SUCCEEDED', retryMessages.succeeded, {
      retrySuccessId: target.retrySuccessId,
    });
  const running = await db.execution.findFirst({
    where: {
      retryOfId: target.id,
      organizationId: target.organizationId,
      status: { in: ['QUEUED', 'RUNNING', 'SUSPENDED'] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
  if (running)
    return new ExecutionControlError('RETRY_IN_PROGRESS', retryMessages.inProgress, { retryId: running.id });
  if (!target.failedNodeId)
    return new ExecutionControlError(
      'RETRY_POINT_MISSING',
      target.errorCode === 'WAIT_EXPIRED' ? retryMessages.waitExpired : retryMessages.pointMissing,
    );
  if (!target.leadId) return new ExecutionControlError('RETRY_POINT_MISSING', retryMessages.leadMissing);
  // FOR SHARE serializa com a desativação (FOR UPDATE), como em enqueueInTransaction.
  const flows = lock
    ? await db.$queryRaw<Array<{ active: boolean; archivedAt: Date | null }>>`
        SELECT "active", "archivedAt" FROM "Workflow"
        WHERE "id"=${target.workflowId} AND "organization_id"=${target.organizationId} FOR SHARE`
    : await db.workflow.findMany({
        where: { id: target.workflowId, organizationId: target.organizationId },
        select: { active: true, archivedAt: true },
      });
  if (!flows[0] || flows[0].archivedAt)
    return new ExecutionControlError('WORKFLOW_INACTIVE', retryMessages.archived);
  if (!flows[0].active) return new ExecutionControlError('WORKFLOW_INACTIVE', retryMessages.inactive);
  return null;
}

/** Versão usada por cada modo: a da execução (`original`) ou a publicada mais recente (`current`). */
async function retryVersion(db: Db, target: RetryTarget, mode: RetryMode): Promise<RetryVersion | null> {
  const version =
    mode === 'original'
      ? target.versionId
        ? await db.workflowVersion.findFirst({
            where: { id: target.versionId, organizationId: target.organizationId, workflowId: target.workflowId },
          })
        : null
      : await db.workflowVersion.findFirst({
          where: { workflowId: target.workflowId, organizationId: target.organizationId },
          orderBy: { number: 'desc' },
        });
  return version
    ? { id: version.id, number: version.number, snapshot: version.snapshot as unknown as Workflow }
    : null;
}

/** Recusas que dependem do modo: bloco ausente na versão mais recente, versão ou conexões inválidas. */
async function versionRefusal(
  db: Db,
  target: RetryTarget,
  mode: RetryMode,
  version: RetryVersion | null,
  originalSnapshot: Workflow | null,
  wording: 'request' | 'availability',
) {
  if (!version) return new ExecutionControlError('RETRY_POINT_MISSING', retryMessages.pointMissing);
  const nodeId = target.failedNodeId!;
  // Compara pelo id do bloco, nunca pelo nome.
  if (mode === 'current' && !version.snapshot.nodes?.some((n) => n.id === nodeId)) {
    const name = originalSnapshot?.nodes?.find((n) => n.id === nodeId)?.name ?? nodeId;
    return new ExecutionControlError(
      'RETRY_NODE_MISSING',
      `O bloco “${name}” não existe na versão publicada mais recente (versão ${version.number}). Repita com a versão original ou publique uma versão que tenha esse bloco.`,
      { nodeId, versionNumber: version.number },
    );
  }
  if (validateWorkflow(version.snapshot).length)
    return new ExecutionControlError(
      'RETRY_VALIDATION',
      wording === 'request'
        ? retryMessages.validation
        : `A versão ${version.number} não passa na validação. Publique uma versão corrigida e repita com a versão mais recente.`,
    );
  try {
    // O gatilho não roda de novo: a conta do gatilho de mensagem não precisa estar conectada.
    await validateConnections(db as Prisma.TransactionClient, version.snapshot, target.organizationId, true);
  } catch {
    return new ExecutionControlError(
      'RETRY_VALIDATION',
      wording === 'request'
        ? retryMessages.validation
        : `Uma conta usada pela versão ${version.number} está desconectada, desligada ou sem template aprovado. Revise as conexões em Integrações e tente de novo.`,
    );
  }
  return null;
}

const retryTargetSelect = {
  id: true,
  organizationId: true,
  workflowId: true,
  status: true,
  versionId: true,
  leadId: true,
  failedNodeId: true,
  retrySuccessId: true,
  errorCode: true,
} satisfies Prisma.ExecutionSelect;

/**
 * Repete uma execução que falhou ou quebrou: cria uma execução nova na fila, ligada à original, que
 * recomeça no bloco que falhou (ou no gatilho, quando a falha foi antes de qualquer bloco). Assíncrona:
 * quem chama recebe a nova execução QUEUED e não espera terminar.
 */
export async function retryExecution(
  prisma: PrismaClient,
  params: { organizationId: string; executionId: string; mode: RetryMode },
) {
  return prisma.$transaction(
    async (tx) => {
      // Mesma ordem de travas do worker (lead antes das execuções): o segmento de uma repetição trava
      // o lead e, ao concluir, grava `retrySuccessId` nas anteriores; travar a original antes do lead
      // (a FK da nova linha pede KEY SHARE no lead) poderia formar um ciclo.
      const scoped = await tx.execution.findFirst({
        where: { id: params.executionId, organizationId: params.organizationId },
        select: { leadId: true },
      });
      if (!scoped) throw executionNotFound();
      if (scoped.leadId)
        await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "id"=${scoped.leadId} FOR KEY SHARE`;
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Execution" WHERE "id"=${params.executionId}
          AND "organization_id"=${params.organizationId} FOR UPDATE`;
      if (!rows[0]) throw executionNotFound();
      const original = await tx.execution.findUniqueOrThrow({
        where: { id: params.executionId },
        select: {
          ...retryTargetSelect,
          eventKey: true,
          eventData: true,
          retryState: true,
          retryMode: true,
          createdAt: true,
        },
      });
      const common = await commonRefusal(tx, original, true);
      if (common) throw common;
      const version = await retryVersion(tx, original, params.mode);
      const originalSnapshot =
        params.mode === 'current' ? ((await retryVersion(tx, original, 'original'))?.snapshot ?? null) : null;
      const refusal = await versionRefusal(tx, original, params.mode, version, originalSnapshot, 'request');
      if (refusal) throw refusal;
      // O prefixo do eventKey continua no começo (o worker reconhece `whatsapp:` por ele).
      let n = (await tx.execution.count({ where: { retryOfId: original.id } })) + 1;
      const key = () => `${original.eventKey}#repeticao-${n}`;
      while (
        await tx.execution.findUnique({
          where: {
            organizationId_workflowId_eventKey: {
              organizationId: original.organizationId,
              workflowId: original.workflowId,
              eventKey: key(),
            },
          },
          select: { id: true },
        })
      )
        n++;
      const execution = await tx.execution.create({
        data: {
          organizationId: original.organizationId,
          workflowId: original.workflowId,
          leadId: original.leadId,
          versionId: version!.id,
          eventKey: key(),
          status: 'QUEUED',
          // Inclui `_event`, que o worker usa para reconhecer evento de WhatsApp.
          eventData: original.eventData ?? Prisma.DbNull,
          retryOfId: original.id,
          retryMode: params.mode,
          startState: original.retryState ?? Prisma.DbNull,
        },
      });
      return {
        execution,
        original: {
          id: original.id,
          status: original.status,
          createdAt: original.createdAt,
          retryMode: original.retryMode,
        },
      };
    },
    // Um segmento do mesmo lead pode segurar a trava do lead por até 20 s.
    { timeout: 30000, maxWait: 5000 },
  );
}

/**
 * Disponibilidade de repetição para o detalhe da execução, com o motivo em pt-BR de cada recusa.
 * Mesmas regras de `retryExecution`, sem travar linhas.
 */
export async function retryAvailability(
  db: Db,
  execution: RetryTarget,
  role: string,
): Promise<{ original: RetryOption; current: RetryOption }> {
  const [original, current] = await Promise.all([
    retryVersion(db, execution, 'original'),
    retryVersion(db, execution, 'current'),
  ]);
  const option = (version: RetryVersion | null, reason: string | null): RetryOption => ({
    allowed: !reason,
    reason,
    versionId: version?.id ?? null,
    versionNumber: version?.number ?? null,
  });
  if (!['owner', 'editor'].includes(role))
    return { original: option(original, retryMessages.viewer), current: option(current, retryMessages.viewer) };
  const common = await commonRefusal(db, execution, false);
  if (common) return { original: option(original, common.message), current: option(current, common.message) };
  const snapshot = original?.snapshot ?? null;
  const [originalRefusal, currentRefusal] = await Promise.all([
    versionRefusal(db, execution, 'original', original, snapshot, 'availability'),
    versionRefusal(db, execution, 'current', current, snapshot, 'availability'),
  ]);
  return {
    original: option(original, originalRefusal?.message ?? null),
    current: option(current, currentRefusal?.message ?? null),
  };
}
