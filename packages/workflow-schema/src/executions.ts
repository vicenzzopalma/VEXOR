// Contrato das execuções entre a API e a web (JSON devolvido pela API, datas como texto ISO).
// A web importa daqui; ninguém duplica estes tipos.

export const executionStatuses = [
  'QUEUED', 'RUNNING', 'SUSPENDED', 'COMPLETED', 'FAILED', 'CANCELED', 'CRASHED',
] as const;
export type ExecutionStatus = (typeof executionStatuses)[number];
export const stoppableStatuses = ['QUEUED', 'RUNNING', 'SUSPENDED'] as const;
export type StoppableStatus = (typeof stoppableStatuses)[number];
/** Ordem de exibição do grupo "em andamento": RUNNING antes de QUEUED. */
export const inProgressStatuses = ['RUNNING', 'QUEUED'] as const;
export const terminalStatuses = ['COMPLETED', 'FAILED', 'CANCELED', 'CRASHED'] as const;
export const retryableStatuses = ['FAILED', 'CRASHED'] as const;
export const isStoppableStatus = (status: string): status is StoppableStatus =>
  (stoppableStatuses as readonly string[]).includes(status);
export const isInProgressStatus = (status: string) => (inProgressStatuses as readonly string[]).includes(status);
export const isTerminalStatus = (status: string) => (terminalStatuses as readonly string[]).includes(status);
export const isRetryableStatus = (status: string) => (retryableStatuses as readonly string[]).includes(status);

export const executionStatusLabels: Record<ExecutionStatus, string> = {
  QUEUED: 'Na fila',
  RUNNING: 'Em andamento',
  SUSPENDED: 'Aguardando',
  COMPLETED: 'Concluída',
  FAILED: 'Falhou',
  CANCELED: 'Cancelada',
  CRASHED: 'Quebrada',
};
export const executionStatusHints: Record<ExecutionStatus, string> = {
  QUEUED: 'Esperando um processador livre para começar.',
  RUNNING: 'Processando os blocos agora.',
  SUSPENDED: 'Parada num bloco de espera; continua sozinha na data marcada.',
  COMPLETED: 'Todos os blocos do caminho terminaram.',
  FAILED: 'Um bloco ou uma regra falhou; os blocos seguintes não rodaram.',
  CANCELED: 'Parada por uma pessoa; os blocos seguintes não vão rodar.',
  CRASHED: 'Falha do sistema: o processamento parou no meio, sem erro de bloco. Repita para continuar.',
};

export type RetryMode = 'original' | 'current';
export type CrashDetector = 'LEASE_EXPIRED' | 'START_FAILURE' | 'PERSISTENCE_FAILURE';
export const crashDetectorLabels: Record<CrashDetector, string> = {
  LEASE_EXPIRED: 'O processador parou no meio da etapa várias vezes seguidas.',
  START_FAILURE: 'Os dados guardados desta execução não puderam ser lidos.',
  PERSISTENCE_FAILURE: 'O banco de dados não conseguiu gravar o resultado da etapa.',
};
export type ExecutionTermination =
  | {
      kind: 'canceled';
      at: string;
      reason: 'manual' | 'bulk';
      previousStatus: StoppableStatus;
      by: { membershipId: string | null; name: string };
      canceledDeliveries: number;
    }
  | {
      kind: 'crashed';
      at: string;
      detector: CrashDetector;
      errorCode: string;
      nodeId: string | null;
      attempts: number;
    };

export type ExecutionStepRecord = {
  id: string;
  nodeId: string;
  nodeType: string;
  name: string;
  status: 'success' | 'failed' | 'skipped';
  input: unknown;
  output: unknown;
  durationMs: number;
  message: string;
  createdAt: string;
};
export type ExecutionCheckpointRecord = {
  id: string;
  nodeId: string;
  nextNodeId: string | null;
  versionId: string;
  resumeAt: string;
  expiresAt: string | null;
  status: 'WAITING' | 'READY' | 'CONSUMED' | 'EXPIRED' | 'FAILED' | 'CANCELED';
  suspendedAt: string;
  resumedAt: string | null;
  consumedAt: string | null;
  recoveryError: string | null;
};
export type ExecutionNotificationRecord = {
  id: string;
  channel: string;
  recipient: string;
  title: string;
  message: string;
  status: string;
  errorCode: string | null;
  nodeId: string | null;
  createdAt: string;
};
export type ExecutionLeadSummary = {
  id: string;
  name: string;
  company: string;
  status: string;
  assignedTo: string | null;
  tags: unknown;
};
export type ExecutionListItem = {
  id: string;
  workflowId: string;
  eventKey: string;
  status: ExecutionStatus;
  attempt: number;
  versionId: string | null;
  errorCode: string | null;
  attemptHistory: unknown;
  durationMs: number | null;
  result: unknown;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  stepsCount: number;
  leadSummary: ExecutionLeadSummary | null;
  steps: ExecutionStepRecord[];
  notifications: ExecutionNotificationRecord[];
  checkpoints: ExecutionCheckpointRecord[];
  failedNodeId: string | null;
  retryOfId: string | null;
  retryMode: RetryMode | null;
  retrySuccessId: string | null;
  termination: ExecutionTermination | null;
  /** Calculados para o papel da sessão. */
  canStop: boolean;
  canRetry: boolean;
};
export type ExecutionLink = { id: string; status: ExecutionStatus; createdAt: string; retryMode: RetryMode | null };
export type RetryOption = {
  allowed: boolean;
  /** Motivo em pt-BR quando não é permitido. */
  reason: string | null;
  versionId: string | null;
  versionNumber: number | null;
};
export type ExecutionDetail = ExecutionListItem & {
  lead: {
    id: string;
    name: string;
    company: string;
    email: string;
    budget: number;
    score: number;
    status: string;
    assignedTo: string | null;
    tags: unknown;
  } | null;
  workflow: { id: string; name: string; active: boolean; archived: boolean };
  version: { id: string; number: number } | null;
  /** Nome do bloco de `failedNodeId` na versão da execução. */
  failedNodeName: string | null;
  /** A repetição recomeça do gatilho (falha de sistema ou de configuração no primeiro segmento). */
  retryFromStart: boolean;
  retryOf: ExecutionLink | null;
  /** Repetições desta execução, mais nova primeiro (até 20). */
  retries: ExecutionLink[];
  retry: { original: RetryOption; current: RetryOption };
};
export type ExecutionSearchResult = {
  items: ExecutionListItem[];
  total: number;
  page: number;
  pageSize: number;
  /** Execuções RUNNING e QUEUED que casam com os filtros (aparecem primeiro na página 1). */
  inProgressCount: number;
  /** Execuções paráveis que casam com os filtros, por estado. */
  stoppable: Record<StoppableStatus, number>;
};
export type StopExecutionResult = {
  execution: ExecutionListItem;
  alreadyStopped: boolean;
  canceledDeliveries: number;
};
export type StopExecutionsRequest = {
  statuses: StoppableStatus[];
  projectId?: string;
  workflowId?: string;
  from?: string;
  until?: string;
};
export type StopExecutionsResult = {
  stopped: number;
  notStopped: number;
  canceledDeliveries: number;
  limitReached: boolean;
};
export type RetryExecutionRequest = { mode: RetryMode };
export type RetryExecutionResult = { execution: ExecutionListItem; original: ExecutionLink };
export type ExecutionControlErrorCode =
  | 'ACTIVATION_OWNER_ONLY'
  | 'EXECUTION_NOT_STOPPABLE'
  | 'EXECUTION_BUSY'
  | 'RETRY_STATUS'
  | 'RETRY_ALREADY_SUCCEEDED'
  | 'RETRY_IN_PROGRESS'
  | 'RETRY_POINT_MISSING'
  | 'RETRY_NODE_MISSING'
  | 'WORKFLOW_INACTIVE';
