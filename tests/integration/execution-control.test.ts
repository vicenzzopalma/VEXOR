import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PrismaClient, type ExecutionStatus, type Prisma } from '@prisma/client';
import { createSdrTemplate, sampleLead, type Workflow } from '@eimax/workflow-schema';
import { processReservedExecution, reserveExecution, resumeDueExecution } from '@eimax/workflow-runtime';
import { durableFixture } from '../fixtures/durable-flow';

// Fatia 4: parar (uma e várias), cancelada e quebrada, repetir a partir do bloco que falhou.
process.env.DATABASE_URL ??= 'postgresql://eimax:eimax_local_only@127.0.0.1:55432/eimax_test?schema=public';
const db = new PrismaClient();
const sessions = JSON.parse(readFileSync('.local/development-sessions.json', 'utf8'));
const suffix = randomUUID().slice(0, 8);
/** Todas as respostas JSON da API neste arquivo, para conferir o que nunca pode sair. */
const responses: Array<{ path: string; data: unknown }> = [];
/** Lead da repetição bem-sucedida (o detalhe dele traz execuções com ponto de repetição). */
let retriedLeadId: string | undefined;
const past = new Date('2000-01-01T00:00:00.000Z');
const future = new Date('2999-01-01T00:00:00.000Z');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path: string, role = 'owner', method = 'GET', body?: unknown) {
  const response = await fetch(`http://127.0.0.1:4000${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${sessions[role] ?? 'invalid'}`,
      'Content-Type': 'application/json',
      'x-eimax-client': 'workspace',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  responses.push({ path, data });
  return { status: response.status, data };
}

/** Cria o fluxo pela API num projeto próprio, salva o rascunho e publica a versão 1. */
async function publishedFlow(draft: Workflow) {
  const project = await request('/projects', 'owner', 'POST', { name: `${draft.name} projeto` });
  expect(project.status).toBe(201);
  const created = await request(`/projects/${project.data.id}/workflows`, 'owner', 'POST', { name: draft.name });
  expect(created.status).toBe(201);
  const version = await publish(created.data.id, draft);
  return { id: created.data.id as string, projectId: project.data.id as string, version };
}
async function publish(id: string, draft: Workflow) {
  const current = await db.workflow.findUniqueOrThrow({ where: { id } });
  const saved = await request(`/workflows/${id}`, 'owner', 'PATCH', { revision: current.revision, draft });
  expect(saved.status).toBe(200);
  const version = await request(`/workflows/${id}/publish`, 'owner', 'POST', { revision: saved.data.revision });
  expect(version.status).toBe(201);
  return version.data as { id: string; number: number };
}
async function execute(workflowId: string, lead: object = sampleLead, versionId?: string) {
  const res = await request(`/workflows/${workflowId}/execute`, 'owner', 'POST', {
    lead,
    ...(versionId ? { versionId } : {}),
  });
  expect(res.status).toBe(201);
  return res.data.id as string;
}
/** A fila do banco de teste é compartilhada: a execução alvo vai para o começo antes de reservar. */
async function reserveTarget(id: string, leaseMs?: number) {
  await db.execution.update({ where: { id }, data: { availableAt: past } });
  const job = await reserveExecution(db, leaseMs);
  expect(job?.id).toBe(id);
  return job!;
}
async function runTarget(id: string) {
  return processReservedExecution(db, await reserveTarget(id));
}
const row = (id: string) =>
  db.execution.findUniqueOrThrow({
    where: { id },
    include: { steps: true, checkpoints: true, notifications: true },
  });
const activationRevisionOf = async (id: string) =>
  (await db.workflow.findUniqueOrThrow({ where: { id } })).activationRevision;
const statusesOf = (steps: Array<{ nodeId: string; status: string }>, status: string) =>
  steps
    .filter((s) => s.status === status)
    .map((s) => s.nodeId)
    .sort();
/** Gatilho e etiqueta: termina sem efeito externo nem envio. */
function tagFlow(name: string): Workflow {
  const f = createSdrTemplate();
  return {
    ...f,
    name,
    nodes: [f.nodes[0], f.nodes.find((n) => n.id === 'tag')!],
    edges: [{ id: 'e-tag', source: 'trigger', target: 'tag' }],
  };
}
const forbidden = ['retryState', 'startState', 'payload', 'deliveryToken'];
function forbiddenKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => forbiddenKeys(item, `${path}[${i}]`));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([key, item]) => [
      ...(forbidden.includes(key) ? [`${path}.${key}`] : []),
      ...forbiddenKeys(item, `${path}.${key}`),
    ]);
  return [];
}

afterAll(() => db.$disconnect());

describe.sequential('Parar execuções', () => {
  let flow: { id: string; projectId: string };
  beforeAll(async () => {
    flow = await publishedFlow(tagFlow(`Parar ${suffix}`));
  });

  it('para na fila: CANCELED com quem parou, segunda parada é idempotente e o worker nunca roda', async () => {
    const id = await execute(flow.id);
    // Primeira da fila: se a parada falhasse, a próxima reserva pegaria esta.
    await db.execution.update({ where: { id }, data: { availableAt: past } });
    const stopped = await request(`/executions/${id}/stop`, 'editor', 'POST');
    expect(stopped.status).toBe(201);
    expect(stopped.data).toMatchObject({
      alreadyStopped: false,
      canceledDeliveries: 0,
      execution: {
        id,
        status: 'CANCELED',
        errorCode: 'CANCELED_BY_USER',
        canStop: false,
        canRetry: false,
        termination: {
          kind: 'canceled',
          reason: 'manual',
          previousStatus: 'QUEUED',
          by: { membershipId: 'dev-editor', name: 'Pessoa editor de desenvolvimento' },
          canceledDeliveries: 0,
        },
      },
    });
    expect(stopped.data.execution.finishedAt).toEqual(expect.any(String));
    const again = await request(`/executions/${id}/stop`, 'owner', 'POST', {});
    expect(again.status).toBe(201);
    expect(again.data).toMatchObject({ alreadyStopped: true, canceledDeliveries: 0, execution: { status: 'CANCELED' } });
    expect(again.data.execution.termination.by.membershipId).toBe('dev-editor');
    const job = await reserveExecution(db);
    if (job) {
      expect(job.id).not.toBe(id);
      await processReservedExecution(db, job);
    }
    const final = await row(id);
    expect(final).toMatchObject({ status: 'CANCELED', attempt: 0 });
    expect(final.steps).toHaveLength(0);
  });

  it('para em andamento: a reserva antiga é cercada e não grava etapa', async () => {
    const id = await execute(flow.id);
    const job = await reserveTarget(id);
    const stopped = await request(`/executions/${id}/stop`, 'owner', 'POST');
    expect(stopped.status).toBe(201);
    expect(stopped.data.execution).toMatchObject({
      status: 'CANCELED',
      startedAt: expect.any(String),
      durationMs: expect.any(Number),
      termination: { previousStatus: 'RUNNING', by: { membershipId: 'dev-owner' } },
    });
    expect(await processReservedExecution(db, job)).toBeNull();
    const final = await row(id);
    expect(final).toMatchObject({ status: 'CANCELED', leaseToken: null, leaseUntil: null });
    expect(final.steps).toHaveLength(0);
    expect((final.attemptHistory as Array<{ status: string; errorCode?: string }>).map((a) => a.status)).toEqual([
      'CANCELED',
    ]);
  });

  it('para aguardando: checkpoint e envio pendente cancelados; envio em processamento segue', async () => {
    const f = await durableFixture(db, 3600, 'org-local');
    expect((await runTarget(f.execution.id))?.status).toBe('SUSPENDED');
    const base = {
      organizationId: 'org-local',
      executionId: f.execution.id,
      leadId: f.execution.leadId,
      channel: 'EMAIL',
      recipient: 'fixture@example.com',
      title: 'Fixture',
      message: 'Fixture sem envio real',
    };
    // Sem integração: nenhum worker de e-mail reserva estes registros.
    const pending = await db.notification.create({ data: { ...base, status: 'PENDING' } });
    const processing = await db.notification.create({
      data: { ...base, status: 'PROCESSING', processingAt: new Date(), deliveryToken: randomUUID() },
    });
    try {
      const stopped = await request(`/executions/${f.execution.id}/stop`, 'editor', 'POST');
      expect(stopped.status).toBe(201);
      expect(stopped.data).toMatchObject({
        alreadyStopped: false,
        canceledDeliveries: 1,
        execution: {
          status: 'CANCELED',
          finishedAt: expect.any(String),
          termination: { previousStatus: 'SUSPENDED', canceledDeliveries: 1 },
        },
      });
      const final = await row(f.execution.id);
      expect(final.checkpoints.map((c) => c.status)).toEqual(['CANCELED']);
      expect(await db.notification.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
        status: 'FAILED',
        errorCode: 'EXECUTION_CANCELED',
      });
      expect(await db.notification.findUniqueOrThrow({ where: { id: processing.id } })).toMatchObject({
        status: 'PROCESSING',
        errorCode: null,
      });
      // A retomada nunca pega uma execução cancelada, mesmo com a data vencida.
      await db.executionCheckpoint.updateMany({
        where: { executionId: f.execution.id },
        data: { resumeAt: new Date(Date.now() - 1000) },
      });
      expect(await resumeDueExecution(db, { organizationId: 'org-local', executionId: f.execution.id })).toBeNull();
      expect((await row(f.execution.id)).status).toBe('CANCELED');
    } finally {
      await db.notification.update({
        where: { id: processing.id },
        data: { status: 'FAILED', errorCode: 'TEST_FIXTURE_FINISHED', deliveryToken: null },
      });
    }
  });

  it('terminadas respondem 409; outra empresa e inexistente 404; leitor 403; corpo só vazio', async () => {
    for (const status of ['COMPLETED', 'FAILED', 'CRASHED'] as ExecutionStatus[]) {
      const done = await db.execution.create({
        data: { organizationId: 'org-local', workflowId: flow.id, eventKey: `fim-${status}-${suffix}`, status },
      });
      const res = await request(`/executions/${done.id}/stop`, 'owner', 'POST');
      expect(res.status).toBe(409);
      expect(res.data).toMatchObject({ code: 'EXECUTION_NOT_STOPPABLE', status });
      expect(res.data.message).toMatch(
        /^Esta execução já terminou \(.+\)\. Só execuções na fila, em andamento ou aguardando podem ser paradas\.$/,
      );
    }
    const id = await execute(flow.id);
    await db.execution.update({ where: { id }, data: { availableAt: future } });
    expect(await request(`/executions/${id}/stop`, 'other', 'POST')).toMatchObject({
      status: 404,
      data: { message: 'Execução não encontrada.' },
    });
    expect((await request(`/executions/${randomUUID()}/stop`, 'owner', 'POST')).status).toBe(404);
    expect((await request(`/executions/${id}/stop`, 'viewer', 'POST')).status).toBe(403);
    expect((await request(`/executions/${id}/stop`, 'owner', 'POST', { motivo: 'x' })).status).toBe(400);
    expect((await row(id)).status).toBe('QUEUED');
    expect((await request(`/executions/${id}/stop`, 'owner', 'POST')).status).toBe(201);
  });

  it('espera o segmento que segura a linha e decide pelo estado gravado', async () => {
    /** Uma transação de teste trava a linha por ~1 s e grava `write` antes de liberar. */
    async function holdWhileStopping(id: string, write: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      let locked!: () => void;
      const taken = new Promise<void>((resolve) => (locked = resolve));
      const holder = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Execution" WHERE "id"=${id} FOR UPDATE`;
          locked();
          await sleep(1000);
          await write(tx);
        },
        { timeout: 15000 },
      );
      await taken;
      const started = Date.now();
      const stopped = await request(`/executions/${id}/stop`, 'owner', 'POST');
      await holder;
      return { stopped, waited: Date.now() - started };
    }
    const running = await execute(flow.id);
    await db.execution.update({ where: { id: running }, data: { availableAt: future } });
    const first = await holdWhileStopping(running, (tx) =>
      tx.execution.update({
        where: { id: running },
        data: { status: 'RUNNING', attempt: 1, startedAt: new Date(), leaseToken: 'segmento-teste', leaseUntil: future },
      }),
    );
    expect(first.waited).toBeGreaterThanOrEqual(700);
    expect(first.stopped.status).toBe(201);
    expect(first.stopped.data.execution.termination.previousStatus).toBe('RUNNING');

    const finishing = await execute(flow.id);
    await db.execution.update({ where: { id: finishing }, data: { availableAt: future } });
    const second = await holdWhileStopping(finishing, async (tx) => {
      await tx.execution.update({ where: { id: finishing }, data: { status: 'RUNNING', startedAt: new Date() } });
      await tx.execution.update({ where: { id: finishing }, data: { status: 'COMPLETED', finishedAt: new Date() } });
    });
    expect(second.waited).toBeGreaterThanOrEqual(700);
    expect(second.stopped).toMatchObject({ status: 409, data: { code: 'EXECUTION_NOT_STOPPABLE', status: 'COMPLETED' } });
  });

  it('para em lote respeitando filtros, estados e empresa', async () => {
    const window = { from: '2026-02-01T00:00:00.000Z', until: '2026-02-02T00:00:00.000Z' };
    const inside = new Date('2026-02-01T12:00:00.000Z');
    const batch = await publishedFlow(tagFlow(`Lote ${suffix}`));
    const make = (status: ExecutionStatus, extra: object = {}) =>
      db.execution.create({
        data: { organizationId: 'org-local', workflowId: batch.id, eventKey: randomUUID(), status, createdAt: inside, ...extra },
      });
    const queued = await Promise.all([1, 2, 3].map(() => make('QUEUED', { availableAt: future })));
    const running = await Promise.all([1, 2].map(() => make('RUNNING', { leaseToken: 'lote', leaseUntil: future })));
    const completed = await make('COMPLETED');
    const outside = await make('QUEUED', { availableAt: future, createdAt: new Date('2026-03-01T00:00:00.000Z') });
    const body = { statuses: ['QUEUED'], workflowId: batch.id, ...window };
    expect((await request('/executions/stop', 'viewer', 'POST', body)).status).toBe(403);
    const first = await request('/executions/stop', 'editor', 'POST', body);
    expect(first.status).toBe(201);
    expect(first.data).toEqual({ stopped: 3, notStopped: 0, canceledDeliveries: 0, limitReached: false });
    for (const q of queued)
      expect(await row(q.id)).toMatchObject({
        status: 'CANCELED',
        termination: { reason: 'bulk', previousStatus: 'QUEUED', by: { membershipId: 'dev-editor' } },
      });
    expect((await row(outside.id)).status).toBe('QUEUED');
    expect((await row(running[0].id)).status).toBe('RUNNING');
    expect((await row(completed.id)).status).toBe('COMPLETED');
    const byProject = await request('/executions/stop', 'owner', 'POST', {
      statuses: ['RUNNING', 'SUSPENDED'],
      projectId: batch.projectId,
      ...window,
    });
    expect(byProject.data).toEqual({ stopped: 2, notStopped: 0, canceledDeliveries: 0, limitReached: false });
    // Outra empresa: projeto de lá é 404 e filtro por fluxo de lá não para nada.
    const foreignFlow = await db.workflow.create({ data: { organizationId: 'org-other', draft: createSdrTemplate() } });
    const foreign = await db.execution.create({
      data: {
        organizationId: 'org-other',
        workflowId: foreignFlow.id,
        eventKey: randomUUID(),
        status: 'QUEUED',
        availableAt: future,
        createdAt: inside,
      },
    });
    expect(
      (await request('/executions/stop', 'owner', 'POST', { statuses: ['QUEUED'], projectId: foreignFlow.projectId }))
        .status,
    ).toBe(404);
    expect(
      (await request('/executions/stop', 'owner', 'POST', { statuses: ['QUEUED'], workflowId: foreignFlow.id })).data,
    ).toMatchObject({ stopped: 0 });
    expect((await row(foreign.id)).status).toBe('QUEUED');
    expect(
      (await request('/executions/stop', 'other', 'POST', { statuses: ['QUEUED'], workflowId: foreignFlow.id })).data,
    ).toMatchObject({ stopped: 1 });
    for (const invalid of [
      {},
      { statuses: [] },
      { statuses: ['COMPLETED'] },
      { statuses: ['QUEUED'], organizationId: 'org-other' },
      { statuses: ['QUEUED'], from: window.until, until: window.from },
    ])
      expect((await request('/executions/stop', 'owner', 'POST', invalid)).status).toBe(400);
    expect((await request(`/executions/${outside.id}/stop`, 'owner', 'POST')).status).toBe(201);
  });

  it('o lote para no máximo 200 por chamada e avisa que há mais', async () => {
    const many = await publishedFlow(tagFlow(`Lote grande ${suffix}`));
    await db.execution.createMany({
      data: Array.from({ length: 201 }, () => ({
        organizationId: 'org-local',
        workflowId: many.id,
        eventKey: randomUUID(),
        status: 'QUEUED' as const,
        availableAt: future,
      })),
    });
    const body = { statuses: ['QUEUED'], workflowId: many.id };
    const first = await request('/executions/stop', 'owner', 'POST', body);
    expect(first.data).toEqual({ stopped: 200, notStopped: 0, canceledDeliveries: 0, limitReached: true });
    const second = await request('/executions/stop', 'owner', 'POST', body);
    expect(second.data).toEqual({ stopped: 1, notStopped: 0, canceledDeliveries: 0, limitReached: false });
    expect(await db.execution.count({ where: { workflowId: many.id, status: 'CANCELED' } })).toBe(201);
  }, 120000);

  it('o banco recusa COMPLETED → CANCELED e CANCELED → RUNNING, aceita QUEUED → CRASHED e prende a repetição ao fluxo', async () => {
    const make = (status: ExecutionStatus) =>
      db.execution.create({
        data: { organizationId: 'org-local', workflowId: flow.id, eventKey: randomUUID(), status, availableAt: future },
      });
    const completed = await make('COMPLETED');
    await expect(
      db.execution.update({ where: { id: completed.id }, data: { status: 'CANCELED' } }),
    ).rejects.toThrow(/INVALID_EXECUTION_TRANSITION/);
    const canceled = await make('CANCELED');
    await expect(
      db.execution.update({ where: { id: canceled.id }, data: { status: 'RUNNING' } }),
    ).rejects.toThrow(/INVALID_EXECUTION_TRANSITION/);
    const queued = await make('QUEUED');
    expect(await db.execution.update({ where: { id: queued.id }, data: { status: 'CRASHED' } })).toMatchObject({
      status: 'CRASHED',
    });
    // Terminal aceita outras colunas (a repetição bem-sucedida é gravada numa FAILED).
    const failed = await make('FAILED');
    expect(await db.execution.update({ where: { id: failed.id }, data: { retrySuccessId: queued.id } })).toMatchObject({
      retrySuccessId: queued.id,
    });
    await expect(db.execution.update({ where: { id: failed.id }, data: { retryMode: 'rascunho' } })).rejects.toThrow();
    // A repetição só aponta para execução do mesmo fluxo e da mesma empresa.
    const otherFlow = await db.workflow.create({ data: { organizationId: 'org-local', draft: createSdrTemplate() } });
    await expect(
      db.execution.create({
        data: { organizationId: 'org-local', workflowId: otherFlow.id, eventKey: randomUUID(), retryOfId: failed.id },
      }),
    ).rejects.toThrow();
  });
});

describe.sequential('Execuções quebradas e falha de configuração', () => {
  let flow: Awaited<ReturnType<typeof publishedFlow>>;
  beforeAll(async () => {
    flow = await publishedFlow(tagFlow(`Quebrada ${suffix}`));
  });

  it('lease vencido seguidas vezes termina CRASHED; repetir recomeça do gatilho e conclui', async () => {
    const id = await execute(flow.id);
    await db.execution.update({ where: { id }, data: { maxAttempts: 1 } });
    await reserveTarget(id, 20);
    await sleep(80);
    expect(await reserveExecution(db)).toBeNull();
    const crashed = await row(id);
    expect(crashed).toMatchObject({
      status: 'CRASHED',
      errorCode: 'ATTEMPTS_EXHAUSTED',
      failedNodeId: 'trigger',
      retryState: null,
      leaseToken: null,
      termination: {
        kind: 'crashed',
        detector: 'LEASE_EXPIRED',
        errorCode: 'ATTEMPTS_EXHAUSTED',
        nodeId: 'trigger',
        attempts: 1,
      },
    });
    expect((crashed.attemptHistory as Array<{ status: string }>).map((a) => a.status)).toEqual(['ABANDONED']);
    const detail = await request(`/executions/${id}`, 'editor');
    expect(detail.data).toMatchObject({
      status: 'CRASHED',
      failedNodeName: 'Novo lead recebido',
      retryFromStart: true,
      canRetry: true,
      retry: { original: { allowed: true, reason: null, versionNumber: 1 }, current: { allowed: true } },
    });
    const retried = await request(`/executions/${id}/retry`, 'editor', 'POST', { mode: 'original' });
    expect(retried.status).toBe(201);
    expect(retried.data.execution).toMatchObject({ status: 'QUEUED', retryOfId: id, retryMode: 'original' });
    expect(await runTarget(retried.data.execution.id)).toMatchObject({ status: 'COMPLETED' });
    const done = await row(retried.data.execution.id);
    expect(statusesOf(done.steps, 'success')).toEqual(['tag', 'trigger']);
    expect((await row(id)).retrySuccessId).toBe(done.id);
  });

  it('contexto ilegível termina CRASHED com START_FAILURE', async () => {
    const id = await execute(flow.id);
    await db.execution.update({ where: { id }, data: { eventData: { invalido: true } } });
    expect(await runTarget(id)).toMatchObject({ status: 'CRASHED', errorCode: 'EXECUTION_CONTEXT_FAILURE' });
    const crashed = await row(id);
    expect(crashed).toMatchObject({
      failedNodeId: 'trigger',
      termination: { kind: 'crashed', detector: 'START_FAILURE', nodeId: 'trigger', attempts: 1 },
    });
    expect(crashed.steps).toHaveLength(0);
    expect((crashed.attemptHistory as Array<{ status: string }>).at(-1)?.status).toBe('CRASHED');
  });

  it('falha de configuração termina FAILED com o código e pode ser repetida depois de resolver', async () => {
    const integration = await db.integrationConnection.create({
      data: {
        organizationId: 'org-local',
        provider: 'RESEND',
        name: `E-mail de teste ${suffix}`,
        enabled: true,
        state: 'CONNECTED',
        settings: { from: 'equipe@example.com' },
        credentials: 'fixture-sem-envio',
      },
    });
    try {
      const f = createSdrTemplate();
      const email = f.nodes.find((n) => n.id === 'nurture')!;
      const emailFlow = await publishedFlow({
        ...f,
        name: `Configuração ${suffix}`,
        nodes: [f.nodes[0], f.nodes.find((n) => n.id === 'tag')!, { ...email, config: { ...email.config, connectionId: integration.id } }],
        edges: [
          { id: 'a', source: 'trigger', target: 'tag' },
          { id: 'b', source: 'tag', target: 'nurture' },
        ],
      });
      const id = await execute(emailFlow.id);
      await db.integrationConnection.update({ where: { id: integration.id }, data: { state: 'DISCONNECTED' } });
      expect(await runTarget(id)).toMatchObject({
        status: 'FAILED',
        errorCode: 'EMAIL_CONNECTION_UNAVAILABLE',
        failedNodeId: 'trigger',
        termination: null,
      });
      expect((await row(id)).steps).toHaveLength(0);
      const blocked = await request(`/executions/${id}`, 'owner');
      expect(blocked.data.retry.original).toMatchObject({ allowed: false, versionNumber: 1 });
      expect(blocked.data.retry.original.reason).toMatch(/conta/);
      const refused = await request(`/executions/${id}/retry`, 'owner', 'POST', { mode: 'original' });
      expect(refused).toMatchObject({
        status: 400,
        data: { message: 'Execução não enfileirada. Verifique a versão publicada, os dados e as conexões do processo.' },
      });
      await db.integrationConnection.update({ where: { id: integration.id }, data: { state: 'CONNECTED' } });
      const detail = await request(`/executions/${id}`, 'owner');
      expect(detail.data).toMatchObject({ canRetry: true, retryFromStart: true, retry: { original: { allowed: true } } });
      const retried = await request(`/executions/${id}/retry`, 'owner', 'POST', { mode: 'original' });
      expect(retried.status).toBe(201);
      // Sem processar: o e-mail iria para a outbox. Parar a repetição na fila encerra o caso.
      expect(
        (await request(`/executions/${retried.data.execution.id}/stop`, 'owner', 'POST')).data.execution.status,
      ).toBe('CANCELED');
    } finally {
      await db.integrationConnection.update({
        where: { id: integration.id },
        data: { state: 'DISCONNECTED', enabled: false },
      });
    }
  });

  it('repetir enquanto uma repetição da cadeia conclui espera o lead em vez de travar em ciclo', async () => {
    const lead = await db.lead.findFirstOrThrow({ where: { workflowId: flow.id } });
    const base = {
      organizationId: 'org-local',
      workflowId: flow.id,
      leadId: lead.id,
      versionId: flow.version.id,
      failedNodeId: 'tag',
      retryState: { lead: sampleLead, outputs: {}, visited: ['trigger'], nextNodeId: 'tag' },
    };
    const first = await db.execution.create({ data: { ...base, eventKey: randomUUID(), status: 'FAILED' } });
    const second = await db.execution.create({
      data: { ...base, eventKey: randomUUID(), status: 'FAILED', retryOfId: first.id, retryMode: 'original' },
    });
    // Repetição da repetição em andamento (fora da fila do worker de teste).
    const third = await db.execution.create({
      data: {
        ...base,
        failedNodeId: null,
        retryState: undefined,
        eventKey: randomUUID(),
        status: 'RUNNING',
        retryOfId: second.id,
        retryMode: 'current',
        leaseToken: 'segmento-teste',
        leaseUntil: future,
      },
    });
    // Simula o fim do segmento do worker: trava a execução e o lead e grava a cadeia por último.
    let locked!: () => void;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const segment = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Execution" WHERE "id"=${third.id} FOR UPDATE`;
        await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "id"=${lead.id} FOR UPDATE`;
        locked();
        await sleep(800);
        await tx.execution.updateMany({ where: { id: { in: [second.id, first.id] } }, data: { retrySuccessId: third.id } });
        await tx.execution.update({
          where: { id: third.id },
          data: { status: 'COMPLETED', finishedAt: new Date(), leaseToken: null, leaseUntil: null },
        });
      },
      { timeout: 15000 },
    );
    await taken;
    const res = await request(`/executions/${first.id}/retry`, 'owner', 'POST', { mode: 'original' });
    await segment;
    expect(res).toMatchObject({ status: 409, data: { code: 'RETRY_ALREADY_SUCCEEDED', retrySuccessId: third.id } });
    expect(await db.execution.count({ where: { retryOfId: first.id } })).toBe(1);
  });

  it('espera vencida continua FAILED e sem ponto de retomada', async () => {
    const f = await durableFixture(db, 1, 'org-local');
    expect((await runTarget(f.execution.id))?.status).toBe('SUSPENDED');
    const checkpoint = (await row(f.execution.id)).checkpoints[0];
    await db.executionCheckpoint.update({
      where: { id: checkpoint.id },
      data: { resumeAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) },
    });
    await resumeDueExecution(db, { organizationId: 'org-local', executionId: f.execution.id });
    expect(await row(f.execution.id)).toMatchObject({ status: 'FAILED', errorCode: 'WAIT_EXPIRED', failedNodeId: null });
    const refused = await request(`/executions/${f.execution.id}/retry`, 'owner', 'POST', { mode: 'original' });
    expect(refused).toMatchObject({
      status: 409,
      data: {
        code: 'RETRY_POINT_MISSING',
        message: 'A espera venceu o prazo configurado; esta execução não pode ser repetida.',
      },
    });
  });
});

describe.sequential('Repetir a partir do bloco que falhou (modelo SDR)', () => {
  let flow: { id: string; projectId: string; version: { id: string; number: number } };
  let original: string;
  let originalKey: string;
  let failedAgain: string;
  beforeAll(async () => {
    flow = await publishedFlow({ ...createSdrTemplate(), name: `Repetir ${suffix}` });
  });

  it('falha em “Atribuir SDR” (equipe padrão) e guarda o ponto de repetição', async () => {
    original = await execute(flow.id);
    expect(await runTarget(original)).toMatchObject({
      status: 'FAILED',
      errorCode: 'ASSIGNMENT_CONFIGURATION_REQUIRED',
      failedNodeId: 'assign',
    });
    const failed = await row(original);
    originalKey = failed.eventKey;
    expect(statusesOf(failed.steps, 'success')).toEqual(['qualify', 'trigger']);
    expect(statusesOf(failed.steps, 'failed')).toEqual(['assign']);
    expect(failed.retryState).toMatchObject({ nextNodeId: 'assign', visited: ['trigger', 'qualify'] });
    const detail = await request(`/executions/${original}`, 'editor');
    expect(detail.status).toBe(200);
    expect(detail.data).toMatchObject({
      status: 'FAILED',
      failedNodeId: 'assign',
      failedNodeName: 'Atribuir SDR',
      retryFromStart: false,
      retryOf: null,
      retries: [],
      canStop: false,
      canRetry: true,
      workflow: { id: flow.id, active: true, archived: false },
      version: { id: flow.version.id, number: 1 },
      lead: { email: '***@***' },
      retry: {
        original: { allowed: true, reason: null, versionId: flow.version.id, versionNumber: 1 },
        current: { allowed: true, reason: null, versionNumber: 1 },
      },
    });
    const viewer = await request(`/executions/${original}`, 'viewer');
    expect(viewer.data).toMatchObject({
      canRetry: false,
      canStop: false,
      retry: {
        original: { allowed: false, reason: 'Somente proprietário ou editor pode repetir execuções.' },
        current: { allowed: false, reason: 'Somente proprietário ou editor pode repetir execuções.' },
      },
    });
    expect((await request(`/executions/${original}/retry`, 'viewer', 'POST', { mode: 'original' })).status).toBe(403);
    expect((await request(`/executions/${original}/retry`, 'other', 'POST', { mode: 'original' })).status).toBe(404);
    expect((await request(`/executions/${randomUUID()}/retry`, 'owner', 'POST', { mode: 'original' })).status).toBe(404);
    for (const body of [undefined, {}, { mode: 'rascunho' }, { mode: 'original', extra: 1 }])
      expect((await request(`/executions/${original}/retry`, 'owner', 'POST', body)).status).toBe(400);
  });

  it('original falha de novo no mesmo bloco; a versão atual conclui sem repetir gatilho e condição', async () => {
    const draft = createSdrTemplate();
    draft.name = `Repetir ${suffix}`;
    draft.nodes.find((n) => n.id === 'assign')!.config.team = 'membership:dev-owner';
    const v2 = await publish(flow.id, draft);
    expect(v2.number).toBe(2);

    const first = await request(`/executions/${original}/retry`, 'editor', 'POST', { mode: 'original' });
    expect(first.status).toBe(201);
    expect(first.data).toMatchObject({
      original: { id: original, status: 'FAILED', retryMode: null },
      execution: {
        status: 'QUEUED',
        retryOfId: original,
        retryMode: 'original',
        versionId: flow.version.id,
        eventKey: `${originalKey}#repeticao-1`,
      },
    });
    expect(await runTarget(first.data.execution.id)).toMatchObject({ status: 'FAILED', failedNodeId: 'assign' });
    const again = await row(first.data.execution.id);
    expect(statusesOf(again.steps, 'failed')).toEqual(['assign']);
    expect(again.steps.some((s) => ['trigger', 'qualify'].includes(s.nodeId))).toBe(false);

    const current = await request(`/executions/${original}/retry`, 'owner', 'POST', { mode: 'current' });
    expect(current.status).toBe(201);
    expect(current.data.execution).toMatchObject({
      retryMode: 'current',
      versionId: v2.id,
      eventKey: `${originalKey}#repeticao-2`,
    });
    expect(await runTarget(current.data.execution.id)).toMatchObject({ status: 'COMPLETED' });
    const done = await row(current.data.execution.id);
    expect(statusesOf(done.steps, 'success')).toEqual(['assign', 'notify', 'tag']);
    expect(statusesOf(done.steps, 'skipped')).toEqual(['nurture']);
    // Gatilho e condição rodaram uma vez só, na original.
    expect(
      await db.executionStep.count({
        where: { executionId: { in: [original, again.id, done.id] }, nodeId: { in: ['trigger', 'qualify'] } },
      }),
    ).toBe(2);
    const lead = await db.lead.findUniqueOrThrow({ where: { id: done.leadId! } });
    retriedLeadId = lead.id;
    expect(lead).toMatchObject({ assignedMembershipId: 'dev-owner', status: 'QUALIFIED', tags: ['Lead qualificado'] });
    expect(await db.notification.count({ where: { leadId: lead.id } })).toBe(1);
    expect((await row(original)).retrySuccessId).toBe(done.id);
    expect((await row(again.id)).retrySuccessId).toBeNull();

    const detail = (await request(`/executions/${original}`)).data;
    expect(detail.retries.map((r: { id: string }) => r.id)).toEqual([done.id, again.id]);
    expect(detail.retries[0]).toMatchObject({ status: 'COMPLETED', retryMode: 'current' });
    expect(detail.retry.original).toMatchObject({ allowed: false, reason: 'Esta execução já foi repetida com sucesso.' });
    expect((await request(`/executions/${done.id}`)).data.retryOf).toMatchObject({
      id: original,
      status: 'FAILED',
      retryMode: null,
    });
    const refused = await request(`/executions/${original}/retry`, 'owner', 'POST', { mode: 'current' });
    expect(refused).toMatchObject({
      status: 409,
      data: { code: 'RETRY_ALREADY_SUCCEEDED', retrySuccessId: done.id, message: 'Esta execução já foi repetida com sucesso.' },
    });
    // A lista do fluxo marca a original como não repetível.
    const list = (await request(`/workflows/${flow.id}/executions`)).data as Array<{ id: string; canRetry: boolean }>;
    expect(list.find((e) => e.id === original)?.canRetry).toBe(false);
  });

  it('duas repetições ao mesmo tempo: uma entra na fila e a outra recebe 409', async () => {
    failedAgain = await execute(flow.id, sampleLead, flow.version.id);
    expect(await runTarget(failedAgain)).toMatchObject({ status: 'FAILED', failedNodeId: 'assign' });
    const [a, b] = await Promise.all([
      request(`/executions/${failedAgain}/retry`, 'owner', 'POST', { mode: 'original' }),
      request(`/executions/${failedAgain}/retry`, 'editor', 'POST', { mode: 'current' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const [created, refused] = a.status === 201 ? [a, b] : [b, a];
    expect(refused.data).toMatchObject({
      code: 'RETRY_IN_PROGRESS',
      retryId: created.data.execution.id,
      message: 'Já existe uma repetição desta execução em andamento.',
    });
    expect((await request(`/executions/${failedAgain}`)).data.retry.current).toMatchObject({
      allowed: false,
      reason: 'Já existe uma repetição desta execução em andamento.',
    });
    // Parar a repetição na fila libera repetir de novo.
    expect((await request(`/executions/${created.data.execution.id}/stop`, 'owner', 'POST')).status).toBe(201);
    expect((await request(`/executions/${failedAgain}`)).data.retry.current.allowed).toBe(true);
  });

  it('versão mais recente sem o bloco: 409 no modo atual; a versão original continua permitida', async () => {
    const draft = createSdrTemplate();
    draft.name = `Repetir ${suffix}`;
    draft.nodes = draft.nodes.filter((n) => n.id !== 'assign');
    draft.edges = draft.edges
      .filter((e) => e.id !== 'e4')
      .map((e) => (e.id === 'e2' ? { ...e, target: 'tag' } : e));
    const v3 = await publish(flow.id, draft);
    expect(v3.number).toBe(3);
    const missing = await request(`/executions/${failedAgain}/retry`, 'owner', 'POST', { mode: 'current' });
    expect(missing).toMatchObject({
      status: 409,
      data: {
        code: 'RETRY_NODE_MISSING',
        nodeId: 'assign',
        versionNumber: 3,
        message:
          'O bloco “Atribuir SDR” não existe na versão publicada mais recente (versão 3). Repita com a versão original ou publique uma versão que tenha esse bloco.',
      },
    });
    expect((await request(`/executions/${failedAgain}`)).data.retry).toMatchObject({
      original: { allowed: true, versionNumber: 1 },
      current: { allowed: false, versionNumber: 3 },
    });
    const allowed = await request(`/executions/${failedAgain}/retry`, 'owner', 'POST', { mode: 'original' });
    expect(allowed.status).toBe(201);
    expect((await request(`/executions/${allowed.data.execution.id}/stop`, 'owner', 'POST')).status).toBe(201);
  });

  it('recusa o que não falhou e falha antiga sem ponto de retomada', async () => {
    const lead = await db.lead.findFirstOrThrow({ where: { workflowId: flow.id } });
    const completed = await db.execution.create({
      data: { organizationId: 'org-local', workflowId: flow.id, eventKey: randomUUID(), status: 'COMPLETED' },
    });
    expect(await request(`/executions/${completed.id}/retry`, 'owner', 'POST', { mode: 'original' })).toMatchObject({
      status: 409,
      data: { code: 'RETRY_STATUS', status: 'COMPLETED', message: 'Só execuções que falharam ou quebraram podem ser repetidas.' },
    });
    const old = await db.execution.create({
      data: {
        organizationId: 'org-local',
        workflowId: flow.id,
        eventKey: randomUUID(),
        status: 'FAILED',
        errorCode: 'ACTION_FAILED',
        leadId: lead.id,
        versionId: flow.version.id,
      },
    });
    expect(await request(`/executions/${old.id}/retry`, 'owner', 'POST', { mode: 'original' })).toMatchObject({
      status: 409,
      data: {
        code: 'RETRY_POINT_MISSING',
        message:
          'Esta execução não guardou um ponto de retomada (terminou antes desta versão do VEXOR). Envie o lead de novo para processá-lo.',
      },
    });
    expect((await request(`/executions/${old.id}`)).data).toMatchObject({ canRetry: false, failedNodeName: null });
  });

  it('fluxo inativo ou arquivado recusa a repetição', async () => {
    const off = await request(`/workflows/${flow.id}/deactivate`, 'editor', 'POST', {
      activationRevision: await activationRevisionOf(flow.id),
    });
    expect(off.status).toBe(201);
    expect(await request(`/executions/${failedAgain}/retry`, 'owner', 'POST', { mode: 'original' })).toMatchObject({
      status: 409,
      data: {
        code: 'WORKFLOW_INACTIVE',
        message: 'O fluxo está inativo. Só o proprietário pode ativá-lo; depois disso, repita a execução.',
      },
    });
    const list = (await request(`/workflows/${flow.id}/executions`)).data as Array<{ id: string; canRetry: boolean }>;
    expect(list.find((e) => e.id === failedAgain)?.canRetry).toBe(false);
    expect((await request(`/workflows/${flow.id}/archive`, 'owner', 'POST')).status).toBe(201);
    expect(await request(`/executions/${failedAgain}/retry`, 'owner', 'POST', { mode: 'original' })).toMatchObject({
      status: 409,
      data: { code: 'WORKFLOW_INACTIVE', message: 'O fluxo está arquivado. Restaure e ative o fluxo para repetir.' },
    });
    expect((await request(`/executions/${failedAgain}`)).data.retry.original).toMatchObject({
      allowed: false,
      reason: 'O fluxo está arquivado. Restaure e ative o fluxo para repetir.',
    });
  });

  it('repetir não duplica aviso de um bloco que rodou antes da falha e marca a cadeia inteira', async () => {
    const f = createSdrTemplate();
    const notify = f.nodes.find((n) => n.id === 'notify')!;
    const assign = f.nodes.find((n) => n.id === 'assign')!;
    const tag = f.nodes.find((n) => n.id === 'tag')!;
    const draft: Workflow = {
      ...f,
      name: `Aviso antes ${suffix}`,
      nodes: [f.nodes[0], notify, assign, tag],
      edges: [
        { id: 'a', source: 'trigger', target: 'notify' },
        { id: 'b', source: 'notify', target: 'assign' },
        { id: 'c', source: 'assign', target: 'tag' },
      ],
    };
    const before = await publishedFlow(draft);
    const id = await execute(before.id);
    expect(await runTarget(id)).toMatchObject({ status: 'FAILED', failedNodeId: 'assign' });
    const leadId = (await row(id)).leadId!;
    expect(await db.notification.count({ where: { leadId } })).toBe(1);
    // Repetição da original que falha de novo; depois, repetição dessa repetição com a versão corrigida.
    const middle = await request(`/executions/${id}/retry`, 'owner', 'POST', { mode: 'original' });
    expect(middle.status).toBe(201);
    expect(await runTarget(middle.data.execution.id)).toMatchObject({ status: 'FAILED', failedNodeId: 'assign' });
    assign.config.team = 'membership:dev-owner';
    await publish(before.id, draft);
    const retried = await request(`/executions/${middle.data.execution.id}/retry`, 'owner', 'POST', {
      mode: 'current',
    });
    expect(retried.status).toBe(201);
    expect(retried.data.execution.retryOfId).toBe(middle.data.execution.id);
    expect(await runTarget(retried.data.execution.id)).toMatchObject({ status: 'COMPLETED' });
    const done = await row(retried.data.execution.id);
    expect(statusesOf(done.steps, 'success')).toEqual(['assign', 'tag']);
    expect(await db.notification.count({ where: { leadId } })).toBe(1);
    // A repetição bem-sucedida fica registrada na intermediária e na original.
    expect((await row(middle.data.execution.id)).retrySuccessId).toBe(done.id);
    expect((await row(id)).retrySuccessId).toBe(done.id);
  });
});

describe.sequential('Busca, listas e dados que nunca saem', () => {
  it('busca filtra CANCELED e CRASHED e devolve as contagens', async () => {
    const flow = await publishedFlow(tagFlow(`Busca ${suffix}`));
    const canceled = await execute(flow.id);
    await request(`/executions/${canceled}/stop`, 'owner', 'POST');
    const crashed = await execute(flow.id);
    await db.execution.update({ where: { id: crashed }, data: { eventData: { invalido: true } } });
    await runTarget(crashed);
    const waiting = await execute(flow.id);
    await db.execution.update({ where: { id: waiting }, data: { availableAt: future } });
    for (const [status, id] of [
      ['CANCELED', canceled],
      ['CRASHED', crashed],
    ]) {
      const res = await request(`/executions/search?workflowId=${flow.id}&status=${status}`);
      expect(res.status).toBe(200);
      expect(res.data).toMatchObject({
        total: 1,
        inProgressCount: 0,
        stoppable: { QUEUED: 0, RUNNING: 0, SUSPENDED: 0 },
        items: [{ id, status }],
      });
      expect((await request(`/projects/${flow.projectId}/executions/search?status=${status}`)).data.total).toBe(1);
    }
    const all = await request(`/executions/search?workflowId=${flow.id}`);
    expect(all.data).toMatchObject({ total: 3, inProgressCount: 1, stoppable: { QUEUED: 1, RUNNING: 0, SUSPENDED: 0 } });
    expect(all.data.items[0]).toMatchObject({ id: waiting, status: 'QUEUED', canStop: true });
    expect((await request(`/executions/search?workflowId=${flow.id}`, 'viewer')).data.items[0].canStop).toBe(false);
    expect((await request(`/executions/${waiting}/stop`, 'owner', 'POST')).status).toBe(201);
  });

  it('nenhuma resposta traz retryState, startState, payload ou deliveryToken', async () => {
    const leadId = retriedLeadId ?? (await db.lead.findFirstOrThrow({ where: { organizationId: 'org-local' } })).id;
    const project = await db.project.findFirstOrThrow({ where: { organizationId: 'org-local' } });
    for (const path of [
      '/executions',
      '/executions/search',
      `/projects/${project.id}/executions`,
      `/leads/${leadId}`,
      '/notifications',
      `/notifications?leadId=${leadId}`,
    ])
      expect((await request(path)).status).toBe(200);
    expect(responses.length).toBeGreaterThan(20);
    expect(responses.flatMap((r) => forbiddenKeys(r.data, r.path))).toEqual([]);
  });
});
