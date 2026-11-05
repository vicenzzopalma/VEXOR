'use client';
// Painel de logs das execuções (base do canvas e diálogo "Consultar resultado"), selos de estado e as regras
// puras do painel. Sem imports com "@/": o teste unitário (Vitest) importa este arquivo e não resolve o apelido.
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  Ban,
  Bell,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CirclePause,
  Clock3,
  Hourglass,
  LoaderCircle,
  Maximize2,
  Repeat,
  ServerCrash,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  crashDetectorLabels,
  executionStatusHints,
  executionStatusLabels,
  isInProgressStatus,
  type ExecutionCheckpointRecord,
  type ExecutionDetail,
  type ExecutionListItem,
  type ExecutionStatus,
  type SimulationResult,
} from '@eimax/workflow-schema';
import { DataPane, stepStatusLabel } from './node-data-view';
import { useVisibleInterval } from './ui';

/* Regras puras (cobertas por tests/unit/execution-logs.test.ts). */

export type LogStep = {
  id?: string;
  nodeId: string;
  name: string;
  status: string;
  input: unknown;
  output: unknown;
  durationMs: number;
  message: string;
};
export type LogCheckpoint = Pick<ExecutionCheckpointRecord, 'id' | 'nodeId' | 'resumeAt' | 'status'>;
export type LogStepRow = { kind: 'step'; key: string; step: LogStep; number: number };
export type LogWaitRow = { kind: 'wait'; key: string; nodeId: string; resumeAt: string; status: string };
export type LogRow = LogStepRow | LogWaitRow;

/** Estado da etapa em minúsculas ("COMPLETED" de APIs antigas vira "success"). */
export const stepState = (status: string) => {
  const value = String(status).toLowerCase();
  return value === 'completed' ? 'success' : value;
};
const isSkipped = (step: Pick<LogStep, 'status'>) => stepState(step.status) === 'skipped';
const isFailed = (step: Pick<LogStep, 'status'>) => stepState(step.status) === 'failed';
const waitRow = (checkpoint: LogCheckpoint): LogWaitRow => ({
  kind: 'wait',
  key: `wait:${checkpoint.id}`,
  nodeId: checkpoint.nodeId,
  resumeAt: checkpoint.resumeAt,
  status: checkpoint.status,
});

/**
 * Linhas do painel: etapas executadas na ordem, numeradas, com um separador "Espera até …" depois de cada
 * bloco de espera (a partir dos checkpoints). As etapas não percorridas ficam à parte, sem número.
 */
export function buildLogRows(steps: LogStep[], checkpoints: LogCheckpoint[] = []) {
  const rows: LogRow[] = [];
  const skipped: LogStepRow[] = [];
  const placed = new Set<string>();
  let number = 0;
  steps.forEach((step, index) => {
    const key = step.id ?? `${step.nodeId}#${index}`;
    if (isSkipped(step)) {
      skipped.push({ kind: 'step', key, step, number: 0 });
      return;
    }
    rows.push({ kind: 'step', key, step, number: ++number });
    for (const checkpoint of checkpoints)
      if (checkpoint.nodeId === step.nodeId && !placed.has(checkpoint.id)) {
        placed.add(checkpoint.id);
        rows.push(waitRow(checkpoint));
      }
  });
  // Espera sem etapa correspondente (dados antigos): o separador fica no fim.
  for (const checkpoint of checkpoints) if (!placed.has(checkpoint.id)) rows.push(waitRow(checkpoint));
  return { rows, skipped };
}

/**
 * Etapa escolhida ao exibir uma execução: a primeira que falhou; sem falha, a última executada. Com a
 * execução na fila ou em andamento, nenhuma (a lista acompanha o fim).
 */
export function initialStepKey(rows: LogRow[], status: string): string | undefined {
  if (isInProgressStatus(status)) return undefined;
  const steps = rows.filter((row): row is LogStepRow => row.kind === 'step');
  return (steps.find((row) => isFailed(row.step)) ?? steps.at(-1))?.key;
}

/**
 * Próxima posição na lista de etapas para J ou seta para baixo, K ou seta para cima, Home e End. `current`
 * -1 é "nenhuma": J vai para a primeira e K para a última. Nas bordas a posição fica onde está. Devolve
 * `undefined` para teclas sem efeito ou lista vazia.
 */
export function nextStepIndex(key: string, current: number, count: number): number | undefined {
  if (count <= 0) return undefined;
  switch (key) {
    case 'j':
    case 'J':
    case 'ArrowDown':
      return current < 0 ? 0 : Math.min(count - 1, current + 1);
    case 'k':
    case 'K':
    case 'ArrowUp':
      return current < 0 ? count - 1 : Math.max(0, current - 1);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return undefined;
  }
}

export const LOGS_MIN_HEIGHT = 160;
export const LOGS_HEIGHT_STEP = 24;
export const clampHeight = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)));
/** Altura do painel: padrão 30% da janela, mínimo 160 px, máximo 75% (60% no celular). */
export function logsHeightBounds(viewport: number, narrow = false) {
  const max = Math.max(LOGS_MIN_HEIGHT, Math.round(viewport * (narrow ? 0.6 : 0.75)));
  return { min: LOGS_MIN_HEIGHT, max, initial: clampHeight(viewport * 0.3, LOGS_MIN_HEIGHT, max) };
}

/**
 * Intervalo de consulta do detalhe de uma execução: 2 s na fila ou em andamento; 15 s aguardando (2 s
 * quando a data de continuar está a 15 s ou menos); terminada, 0 (não consulta mais).
 */
export function detailPollMs(
  execution: { status: string; checkpoints?: Array<{ status: string; resumeAt: string }> | null } | undefined,
  now = Date.now(),
) {
  if (!execution) return 0;
  if (isInProgressStatus(execution.status)) return 2000;
  if (execution.status !== 'SUSPENDED') return 0;
  const due = (execution.checkpoints ?? [])
    .filter((c) => c.status === 'WAITING' || c.status === 'READY')
    .map((c) => Date.parse(c.resumeAt))
    .filter(Number.isFinite);
  return due.some((at) => at - now <= 15000) ? 2000 : 15000;
}

/** Duração legível: "850 ms", "1,2 s", "42 s", "3 min 5 s", "2 h 10 min", "1 d 4 h". */
export function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10000) return `${(Math.floor(ms / 100) / 10).toFixed(1).replace('.', ',')} s`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
/** Tempo ao vivo em segundos inteiros (o cronômetro anda de 1 em 1 s). */
const liveText = (ms: number) => (ms < 60000 ? `${Math.max(0, Math.floor(ms / 1000))} s` : formatDuration(ms));
type Timed = {
  status: string;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
};
/**
 * Duração de uma execução: em andamento conta desde o início, na fila mostra "na fila há …" desde a
 * criação; nos demais estados, a duração registrada.
 */
export function executionTiming(execution: Timed, now: number) {
  if (execution.status === 'RUNNING')
    return { live: true, text: liveText(now - Date.parse(execution.startedAt ?? execution.createdAt)) };
  if (execution.status === 'QUEUED')
    return { live: true, text: `na fila há ${liveText(now - Date.parse(execution.createdAt))}` };
  if (typeof execution.durationMs === 'number') return { live: false, text: formatDuration(execution.durationMs) };
  if (execution.startedAt && execution.finishedAt)
    return {
      live: false,
      text: formatDuration(Date.parse(execution.finishedAt) - Date.parse(execution.startedAt)),
    };
  return { live: false, text: '' };
}

/* Estado da execução: rótulo, dica e ícone próprios (Quebrada não usa o ícone de Falhou). */

const statusIcons: Record<ExecutionStatus, typeof Ban> = {
  QUEUED: Hourglass,
  RUNNING: LoaderCircle,
  SUSPENDED: CirclePause,
  COMPLETED: CircleCheck,
  FAILED: CircleAlert,
  CANCELED: Ban,
  CRASHED: ServerCrash,
};
export const statusLabel = (status: string) => executionStatusLabels[status as ExecutionStatus] ?? status;
export const statusHint = (status: string) => executionStatusHints[status as ExecutionStatus] ?? '';
export function StatusIcon({ status, size = 13 }: { status: string; size?: number }) {
  const Icon = statusIcons[status as ExecutionStatus] ?? CircleDashed;
  return <Icon size={size} aria-hidden="true" className={status === 'RUNNING' ? 'spin' : undefined} />;
}
/**
 * Selo de estado com ícone, rótulo e dica. `describe` acrescenta a dica como texto para o leitor de tela;
 * dentro de botões use `describe={false}` (a dica entraria no nome do botão) e ligue a dica por
 * `aria-describedby`.
 */
export function StatusBadge({
  status,
  describe = true,
  className = '',
}: {
  status: string;
  describe?: boolean;
  className?: string;
}) {
  const hint = statusHint(status);
  return (
    <span
      className={`vx-status state-${status.toLowerCase()}${className ? ` ${className}` : ''}`}
      title={hint || undefined}
      data-status={status}
    >
      <StatusIcon status={status} />
      {statusLabel(status)}
      {describe && hint && <span className="vx-sr-only">. {hint}</span>}
    </span>
  );
}
/** Selos "Repetição" (esta execução repete outra) e "Repetida" (já foi repetida com sucesso). */
export function RetryTags({ execution }: { execution: Pick<ExecutionListItem, 'retryOfId' | 'retrySuccessId'> }) {
  return (
    <>
      {execution.retryOfId && (
        <span className="vx-run-tag" title="Esta execução repete outra que falhou.">
          <Repeat size={11} aria-hidden="true" />
          Repetição
        </span>
      )}
      {execution.retrySuccessId && (
        <span className="vx-run-tag is-done" title="Esta execução já foi repetida com sucesso.">
          <CircleCheck size={11} aria-hidden="true" />
          Repetida
        </span>
      )}
    </>
  );
}

/** Relógio de 1 s só enquanto `active` e com a aba visível. */
export function useLiveNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useVisibleInterval(() => setNow(Date.now()), 1000, active);
  useEffect(() => {
    if (active) setNow(Date.now());
  }, [active]);
  return now;
}
/** Duração da execução; ao vivo (1 s) quando está na fila ou em andamento. */
export function ExecutionDuration({ execution }: { execution: Timed }) {
  const live = isInProgressStatus(execution.status);
  const now = useLiveNow(live);
  const { text } = executionTiming(execution, now);
  return text ? <span className={live ? 'vx-live-duration' : undefined}>{text}</span> : null;
}

const dateTime = (value: string) => new Date(value).toLocaleString('pt-BR');
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/* Faixas de detalhe da execução real: quem parou, por que quebrou, repetições, esperas e notificações. */

type RealRun = ExecutionListItem | ExecutionDetail;
const detailOf = (execution: RealRun) =>
  'retry' in execution && execution.retry ? (execution as ExecutionDetail) : undefined;

export function ExecutionNotes({
  execution,
  reason,
  nodeName,
  onShowExecution,
}: {
  execution: RealRun;
  reason?: string;
  nodeName?: (nodeId: string) => string | undefined;
  onShowExecution?: (id: string) => void;
}) {
  const detail = detailOf(execution);
  const termination = execution.termination;
  const steps = execution.steps ?? [];
  const failedName =
    detail?.failedNodeName ?? (execution.failedNodeId ? nodeName?.(execution.failedNodeId) : undefined);
  const latestRetry = !execution.retrySuccessId ? detail?.retries?.[0] : undefined;
  return (
    <>
      {execution.status === 'CANCELED' && (
        <div className="vx-logs-banner is-canceled" data-testid="execution-canceled">
          <Ban size={15} aria-hidden="true" />
          <div>
            <strong>Cancelada</strong>
            <p>
              {termination?.kind === 'canceled'
                ? `Parada por ${termination.by.name} em ${dateTime(termination.at)}.`
                : statusHint('CANCELED')}
            </p>
            {termination?.kind === 'canceled' && termination.canceledDeliveries > 0 && (
              <p>
                {termination.canceledDeliveries === 1
                  ? '1 envio pendente desta execução foi cancelado.'
                  : `${termination.canceledDeliveries} envios pendentes desta execução foram cancelados.`}
              </p>
            )}
          </div>
        </div>
      )}
      {execution.status === 'CRASHED' && (
        <div className="vx-logs-banner is-crashed" data-testid="execution-crashed">
          <ServerCrash size={15} aria-hidden="true" />
          <div>
            <strong>Quebrada</strong>
            <p>{statusHint('CRASHED')}</p>
            {termination?.kind === 'crashed' && crashDetectorLabels[termination.detector] && (
              <p>{crashDetectorLabels[termination.detector]}</p>
            )}
            {execution.failedNodeId && (
              <p>Interrompida antes de “{failedName ?? execution.failedNodeId}”.</p>
            )}
          </div>
        </div>
      )}
      {reason && execution.status !== 'CANCELED' && (
        <p className="vx-logs-reason">
          Motivo: {reason}
          {execution.errorCode && <code>{execution.errorCode}</code>}
        </p>
      )}
      {execution.retryOfId && (
        <div className="vx-logs-banner is-retry">
          <Repeat size={15} aria-hidden="true" />
          <p>
            {detail?.retryOf
              ? `Repetição da execução de ${dateTime(detail.retryOf.createdAt)}`
              : 'Repetição de outra execução'}
            {execution.retryMode
              ? ` (${execution.retryMode === 'original' ? 'versão original' : 'versão publicada mais recente'})`
              : ''}
            .
          </p>
          {onShowExecution && (
            <button type="button" className="btn" onClick={() => onShowExecution(execution.retryOfId!)}>
              Ver original
            </button>
          )}
        </div>
      )}
      {execution.retrySuccessId && (
        <div className="vx-logs-banner is-retried">
          <CircleCheck size={15} aria-hidden="true" />
          <p>Esta execução foi repetida com sucesso.</p>
          {onShowExecution && (
            <button type="button" className="btn" onClick={() => onShowExecution(execution.retrySuccessId!)}>
              Ver repetição
            </button>
          )}
        </div>
      )}
      {latestRetry && (
        <div className="vx-logs-banner is-retry">
          <Repeat size={15} aria-hidden="true" />
          <p>
            {plural(detail!.retries.length, 'repetição criada', 'repetições criadas')}; a mais recente está “
            {statusLabel(latestRetry.status)}”.
          </p>
          {onShowExecution && (
            <button type="button" className="btn" onClick={() => onShowExecution(latestRetry.id)}>
              Ver repetição
            </button>
          )}
        </div>
      )}
      {(execution.checkpoints ?? []).map((checkpoint) => (
        <div className="info-box vx-logs-checkpoint" key={checkpoint.id}>
          <Clock3 size={16} aria-hidden="true" />
          <div>
            <strong>
              {checkpoint.status === 'WAITING' ? 'Aguardando' : 'Espera registrada'} ·{' '}
              {steps.find((s) => s.nodeId === checkpoint.nodeId)?.name ?? nodeName?.(checkpoint.nodeId) ?? checkpoint.nodeId}
            </strong>
            <p>Suspensão: {dateTime(checkpoint.suspendedAt)}</p>
            <p>Previsão de continuar: {dateTime(checkpoint.resumeAt)}</p>
            {checkpoint.resumedAt && <p>Retomada: {dateTime(checkpoint.resumedAt)}</p>}
            {checkpoint.status === 'CANCELED' && <p>Continuação cancelada.</p>}
            {checkpoint.recoveryError && <p role="alert">Erro de recuperação: {checkpoint.recoveryError}</p>}
          </div>
        </div>
      ))}
      {!!execution.notifications?.length && (
        <details className="vx-logs-notifications">
          <summary>
            <Bell size={13} aria-hidden="true" />
            {plural(execution.notifications.length, 'notificação registrada', 'notificações registradas')}
          </summary>
          <ul>
            {execution.notifications.map((n) => (
              <li key={n.id}>
                <strong>[{n.channel}]</strong> {n.title} → <em>{n.recipient}</em> ({n.status}
                {n.errorCode ? ` · ${n.errorCode}` : ''})
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/* Painel de logs. */

type SimulationRun = SimulationResult & { targetNodeId?: string; reachedTarget?: boolean | null };
const NONE: never[] = [];
const HEIGHT_KEY = 'vx_logs_height';
const COLLAPSED_KEY = 'vx_logs_collapsed';
const NARROW = '(max-width: 760px)';
const readStored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};
// Campos de texto recebem as letras; J e K só navegam fora deles.
const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  !!target.closest(
    'textarea, select, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="button"])',
  );
const stepIcons: Record<string, typeof Ban> = {
  success: CircleCheck,
  failed: CircleAlert,
  skipped: CircleMinus,
  running: LoaderCircle,
};
function StepIcon({ state }: { state: string }) {
  const Icon = stepIcons[state] ?? CircleDashed;
  return <Icon size={14} aria-hidden="true" className={state === 'running' ? 'spin' : undefined} />;
}

/**
 * Painel de logs de uma execução real ou da simulação: cabeçalho com estado, ações e recolher; lista de
 * etapas (J/K, setas, Home, End, Enter e Esc) e Entrada e Saída somente leitura da etapa escolhida. Na base
 * do canvas é redimensionável (mouse, toque e teclado) e lembra altura e recolhido; no diálogo tem altura fixa.
 */
export function ExecutionLogs({
  execution,
  simulation,
  variant = 'canvas',
  totalBlocks,
  versionLabel,
  reason,
  nodeName,
  actions,
  notice,
  onShowExecution,
  onClose,
  onSelectNode,
  onOpenNode,
}: {
  execution?: RealRun;
  simulation?: SimulationRun;
  variant?: 'canvas' | 'dialog';
  /** Total de blocos da versão exibida, para "X de Y blocos". */
  totalBlocks?: number;
  versionLabel?: string;
  /** Motivo do erro já traduzido. */
  reason?: string;
  nodeName?: (nodeId: string) => string | undefined;
  /** Parar e Repetir (só execução real). */
  actions?: ReactNode;
  notice?: ReactNode;
  onShowExecution?: (id: string) => void;
  onClose?: () => void;
  onSelectNode?: (nodeId: string) => void;
  onOpenNode?: (nodeId: string) => void;
}) {
  const bodyId = useId();
  const real = !!execution;
  const status = execution ? execution.status : simulation?.status === 'failed' ? 'FAILED' : 'COMPLETED';
  const steps = (execution?.steps ?? simulation?.steps ?? NONE) as LogStep[];
  const checkpoints = execution?.checkpoints ?? NONE;
  const { rows, skipped } = useMemo(() => buildLogRows(steps, checkpoints), [steps, checkpoints]);
  const runId = execution?.id ?? simulation?.id ?? '';
  const settled = !isInProgressStatus(status);
  const stepRows = useMemo(
    () => [...rows.filter((row): row is LogStepRow => row.kind === 'step'), ...skipped],
    [rows, skipped],
  );
  // Ao trocar de execução e quando ela termina (ou volta a rodar), aplica a regra de seleção.
  const seed = `${runId}|${settled}`;
  const [selection, setSelection] = useState(() => ({ seed, key: initialStepKey(rows, status) }));
  let selectedKey = selection.key;
  if (selection.seed !== seed) {
    selectedKey = initialStepKey(rows, status);
    setSelection({ seed, key: selectedKey });
  }
  const [showSkipped, setShowSkipped] = useState(false);
  const [tab, setTab] = useState<'steps' | 'data'>('steps');
  const listRef = useRef<HTMLUListElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const navigable = useMemo(
    () => [...rows.filter((row): row is LogStepRow => row.kind === 'step'), ...(showSkipped ? skipped : [])],
    [rows, skipped, showSkipped],
  );
  const navigableKeys = navigable.map((row) => row.key);
  const tabbableKey = selectedKey && navigableKeys.includes(selectedKey) ? selectedKey : navigableKeys[0];
  const selectedRow = stepRows.find((row) => row.key === selectedKey);

  // Execução na fila ou em andamento: a lista acompanha o fim.
  useEffect(() => {
    if (settled || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [settled, rows.length]);

  // Altura e recolhido (só na base do canvas), lembrados neste navegador.
  const canvas = variant === 'canvas';
  const [collapsed, setCollapsed] = useState(false);
  const [height, setHeight] = useState<number>();
  const [bounds, setBounds] = useState(() => ({ min: LOGS_MIN_HEIGHT, max: 600, initial: 240 }));
  useEffect(() => {
    if (!canvas) return;
    setCollapsed(readStored(COLLAPSED_KEY) === 'true');
    const measure = () => {
      const next = logsHeightBounds(window.innerHeight, window.matchMedia(NARROW).matches);
      const saved = Number(readStored(HEIGHT_KEY));
      setBounds(next);
      setHeight((current) => clampHeight(current ?? (saved > 0 ? saved : next.initial), next.min, next.max));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [canvas]);
  const shownHeight = height ?? bounds.initial;
  const resizeTo = (value: number, persist: boolean) => {
    const next = clampHeight(value, bounds.min, bounds.max);
    setHeight(next);
    if (persist) store(HEIGHT_KEY, String(next));
  };
  const drag = useRef<{ startY: number; startHeight: number } | undefined>(undefined);
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    store(COLLAPSED_KEY, String(next));
  };

  const focusRow = (key: string) =>
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector<HTMLElement>(`[data-step-key="${CSS.escape(key)}"] .vx-log-select`)
        ?.focus({ preventScroll: false }),
    );
  const select = (key: string | undefined, focus = false) => {
    setSelection({ seed, key });
    const row = stepRows.find((item) => item.key === key);
    if (row) onSelectNode?.(row.step.nodeId);
    if (focus && key) focusRow(key);
  };
  const onListKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target)) return;
    // Teclas de edição não chegam ao canvas: excluir aqui apagaria o bloco selecionado.
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      if (!selectedKey) return;
      event.preventDefault();
      event.stopPropagation();
      select(undefined);
      return;
    }
    if (event.key === 'Enter') {
      const focused = (event.target as HTMLElement).closest('[data-step-key]')?.getAttribute('data-step-key');
      const row = stepRows.find((item) => item.key === (focused ?? selectedKey));
      if (!row || !onOpenNode) return;
      event.preventDefault();
      event.stopPropagation();
      if (row.key !== selectedKey) select(row.key);
      onOpenNode(row.step.nodeId);
      return;
    }
    const next = nextStepIndex(event.key, selectedKey ? navigableKeys.indexOf(selectedKey) : -1, navigable.length);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    select(navigableKeys[next], true);
  };

  const executed = stepRows.filter((row) => !isSkipped(row.step)).length;
  const total = totalBlocks ?? (simulation ? steps.length : undefined);
  const lead = execution
    ? ((execution as ExecutionDetail).lead?.name ?? execution.leadSummary?.name)
    : undefined;
  const startedAt = execution ? (execution.startedAt ?? execution.createdAt) : simulation?.createdAt;
  const kind = real ? 'Execução real' : simulation?.targetNodeId ? 'Teste até um bloco' : 'Simulação';
  const narrow = () => typeof window !== 'undefined' && window.matchMedia(NARROW).matches;

  const renderStep = (row: LogStepRow) => {
    const state = stepState(row.step.status);
    const selected = row.key === selectedKey;
    const tabbable = row.key === tabbableKey;
    return (
      <li
        key={row.key}
        className={`log-step log-${state}${selected ? ' is-selected' : ''}`}
        data-step-key={row.key}
      >
        <button
          type="button"
          className="vx-log-select"
          aria-current={selected || undefined}
          tabIndex={tabbable ? 0 : -1}
          onClick={(event) => {
            select(row.key);
            // No celular, tocar numa etapa mostra os dados dela.
            if (event.detail > 0 && narrow()) setTab('data');
          }}
        >
          <span className="log-number">{row.number ? String(row.number).padStart(2, '0') : '–'}</span>
          <StepIcon state={state} />
          <span className="vx-log-state">{stepStatusLabel(state)}</span>
          <strong>{row.step.name}</strong>
          <span className="log-message">{row.step.message}</span>
          <small>{state === 'skipped' ? 'Não percorrido' : formatDuration(row.step.durationMs)}</small>
        </button>
        {onOpenNode && (
          <button
            type="button"
            className="vx-log-open icon-btn"
            tabIndex={tabbable ? 0 : -1}
            aria-label={`Abrir detalhes do bloco ${row.step.name}`}
            title="Abrir detalhes do bloco (Enter)"
            onClick={() => {
              if (!selected) select(row.key);
              onOpenNode(row.step.nodeId);
            }}
          >
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        )}
      </li>
    );
  };

  const detailStep = selectedRow?.step;
  const detailState = detailStep ? stepState(detailStep.status) : '';
  return (
    <section
      className={`vx-logs is-${variant}${canvas && collapsed ? ' is-collapsed' : ''}`}
      aria-label={real ? 'Resultado da execução real' : 'Resultado da simulação'}
      data-testid="execution-logs"
      data-status={status}
      style={canvas && !collapsed ? { height: shownHeight } : undefined}
    >
      {canvas && !collapsed && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Altura do painel de logs"
          aria-valuemin={bounds.min}
          aria-valuemax={bounds.max}
          aria-valuenow={shownHeight}
          aria-controls={bodyId}
          tabIndex={0}
          className="vx-logs-resize"
          title="Arraste ou use as setas para cima e para baixo para mudar a altura"
          onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            drag.current = { startY: event.clientY, startHeight: shownHeight };
          }}
          onPointerMove={(event) => {
            if (drag.current) resizeTo(drag.current.startHeight + drag.current.startY - event.clientY, false);
          }}
          onPointerUp={(event) => {
            if (!drag.current) return;
            resizeTo(drag.current.startHeight + drag.current.startY - event.clientY, true);
            drag.current = undefined;
          }}
          onPointerCancel={() => {
            if (drag.current) store(HEIGHT_KEY, String(shownHeight));
            drag.current = undefined;
          }}
          onKeyDown={(event) => {
            const next =
              event.key === 'ArrowUp'
                ? shownHeight + LOGS_HEIGHT_STEP
                : event.key === 'ArrowDown'
                  ? shownHeight - LOGS_HEIGHT_STEP
                  : event.key === 'PageUp'
                    ? shownHeight + LOGS_HEIGHT_STEP * 4
                    : event.key === 'PageDown'
                      ? shownHeight - LOGS_HEIGHT_STEP * 4
                      : event.key === 'Home'
                        ? bounds.min
                        : event.key === 'End'
                          ? bounds.max
                          : undefined;
            if (next === undefined) return;
            event.preventDefault();
            event.stopPropagation();
            resizeTo(next, true);
          }}
        >
          <span aria-hidden="true" />
        </div>
      )}
      <header className="vx-logs-head">
        <div
          className="vx-logs-title"
          onClick={canvas ? toggleCollapsed : undefined}
          title={canvas ? (collapsed ? 'Expandir o painel' : 'Recolher o painel') : undefined}
        >
          <span className="vx-logs-kind">{kind}</span>
          <StatusBadge status={status} />
          {execution && <RetryTags execution={execution} />}
          {lead && <strong className="vx-logs-lead">{lead}</strong>}
          <span className="vx-logs-meta">
            {versionLabel && <span>{versionLabel}</span>}
            {startedAt && (
              <span>
                início{' '}
                {new Date(startedAt).toLocaleString('pt-BR', {
                  day: '2-digit',
                  month: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>
            )}
            {execution ? (
              <ExecutionDuration execution={execution} />
            ) : (
              <span>{formatDuration(steps.reduce((sum, step) => sum + (step.durationMs || 0), 0))}</span>
            )}
            <span>
              {total !== undefined
                ? `${executed} de ${total} blocos`
                : plural(executed, 'bloco executado', 'blocos executados')}
            </span>
          </span>
        </div>
        <div className="vx-logs-actions">
          {actions}
          {canvas && (
            <button
              type="button"
              className="icon-btn"
              aria-expanded={!collapsed}
              aria-controls={bodyId}
              aria-label={collapsed ? 'Expandir painel de logs' : 'Recolher painel de logs'}
              title={collapsed ? 'Expandir painel de logs' : 'Recolher painel de logs'}
              onClick={toggleCollapsed}
            >
              {collapsed ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            </button>
          )}
          {onClose && (
            <button type="button" className="icon-btn" aria-label="Fechar resultado" title="Fechar resultado" onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      {!(canvas && collapsed) && (
        <div className="vx-logs-body" id={bodyId} data-tab={tab}>
          <div className="vx-logs-tabs" role="tablist" aria-label="Área do painel de logs">
            {(
              [
                ['steps', 'Etapas'],
                ['data', 'Dados'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => setTab(id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  setTab(tab === 'steps' ? 'data' : 'steps');
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="vx-logs-steps-area" ref={scrollRef} data-area="steps">
            {notice}
            {simulation ? (
              <p className="vx-logs-note">
                <ShieldCheck size={13} aria-hidden="true" />
                {simulation.targetNodeId ? 'Teste até um bloco: só o trecho até ele foi percorrido. ' : ''}
                Nenhuma ação externa foi enviada. Entradas pessoais protegidas.
              </p>
            ) : (
              execution && (
                <ExecutionNotes
                  execution={execution}
                  reason={reason}
                  nodeName={nodeName}
                  onShowExecution={onShowExecution}
                />
              )
            )}
            {stepRows.length === 0 ? (
              <p className="vx-logs-empty" role="status">
                {settled ? 'Nenhuma etapa registrada nesta execução.' : 'Aguardando a primeira etapa…'}
              </p>
            ) : (
              <ul className="vx-logs-steps console-steps" ref={listRef} aria-label="Etapas da execução" onKeyDown={onListKey}>
                {rows.map((row) =>
                  row.kind === 'wait' ? (
                    <li key={row.key} className="vx-logs-wait">
                      <Clock3 size={12} aria-hidden="true" />
                      Espera até {dateTime(row.resumeAt)}
                      {row.status === 'CANCELED' ? ' · cancelada' : row.status === 'EXPIRED' ? ' · vencida' : ''}
                    </li>
                  ) : (
                    renderStep(row)
                  ),
                )}
                {showSkipped && skipped.map(renderStep)}
              </ul>
            )}
            {skipped.length > 0 && (
              <button
                type="button"
                className="vx-logs-more"
                aria-expanded={showSkipped}
                onClick={() => setShowSkipped((value) => !value)}
              >
                {showSkipped
                  ? 'Ocultar blocos não percorridos'
                  : `Mostrar ${plural(skipped.length, 'bloco não percorrido', 'blocos não percorridos')}`}
              </button>
            )}
          </div>
          <div className="vx-logs-detail log-details" data-area="data" role="region" aria-label="Dados da etapa escolhida">
            {detailStep && selectedRow ? (
              <>
                <div className={`vx-logs-detail-head log-${detailState}`}>
                  <StepIcon state={detailState} />
                  <strong>{detailStep.name}</strong>
                  <span>
                    {stepStatusLabel(detailState)}
                    {detailState !== 'skipped' ? ` · ${formatDuration(detailStep.durationMs)}` : ''}
                  </span>
                </div>
                {detailStep.message && (
                  <p className={`vx-logs-message${detailState === 'failed' ? ' is-failed' : ''}`}>
                    {detailStep.message}
                  </p>
                )}
                {detailState === 'skipped' ? (
                  <p className="vx-logs-empty">Este bloco não foi percorrido nesta execução (pertence a outro caminho).</p>
                ) : (
                  <div className="vx-logs-data">
                    <section aria-label="Entrada da etapa" className="vx-logs-pane">
                      <h4>Entrada</h4>
                      <DataPane
                        key={`${runId}:${selectedRow.key}:input`}
                        side="input"
                        label="Entrada"
                        data={detailStep.input}
                        root="lead"
                        fileName={`${detailStep.name}-entrada`}
                        draggable={false}
                      />
                    </section>
                    <section aria-label="Saída da etapa" className="vx-logs-pane">
                      <h4>Saída</h4>
                      <DataPane
                        key={`${runId}:${selectedRow.key}:output`}
                        side="output"
                        label="Saída"
                        data={detailStep.output ?? {}}
                        root={`steps.${detailStep.nodeId}`}
                        fileName={`${detailStep.name}-saida`}
                        draggable={false}
                      />
                    </section>
                  </div>
                )}
              </>
            ) : (
              <p className="vx-logs-empty">
                {settled
                  ? 'Escolha uma etapa para ver a entrada e a saída. Na lista: J e K (ou setas) navegam, Enter abre o bloco.'
                  : 'Acompanhando a execução. Escolha uma etapa para ver os dados dela.'}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
