'use client';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, CircleStop, LoaderCircle, RefreshCw, RotateCcw, TriangleAlert, X, Zap } from 'lucide-react';
import {
  executionStatuses,
  isInProgressStatus,
  stoppableStatuses,
  type StoppableStatus,
} from '@eimax/workflow-schema';
import {
  api,
  ApiError,
  type ExecutionDetail,
  type ExecutionRecord,
  type ExecutionSearchResult,
  type RetryExecutionResult,
  type RetryMode,
  type RetryOption,
  type StopExecutionResult,
  type StopExecutionsRequest,
  type StopExecutionsResult,
  type VersionInfo,
} from '@/lib/api';
import { Button, Dialog, useVisibleInterval } from './ui';
import { ExecutionDuration, RetryTags, StatusBadge, statusHint, statusLabel } from './execution-logs';

const PAGE_SIZE = 20;
/** Atualização automática das listas de execuções (vale para a aba aberta; não é lembrada). */
export const AUTO_REFRESH_MS = 4000;
/** Códigos de erro conhecidos em pt-BR; desconhecidos aparecem como "erro registrado". */
const errorLabels: Record<string, string> = {
  WORKFLOW_INACTIVE: 'fluxo inativo',
  WAIT_EXPIRED: 'espera vencida',
  WAIT_INVALID_DATE: 'data da espera inválida',
  WHATSAPP_CONSENT_REQUIRED: 'sem consentimento de WhatsApp',
  WHATSAPP_TEMPLATE_REQUIRED: 'janela de atendimento encerrada',
  WHATSAPP_CONNECTION_UNAVAILABLE: 'conta de WhatsApp indisponível',
  WHATSAPP_TEMPLATE_NOT_APPROVED: 'modelo de mensagem do WhatsApp não aprovado',
  WHATSAPP_CONVERSATION_EVENT_NOT_SUPPORTED: 'evento de conversa não aceito por esta conta de WhatsApp',
  EMAIL_PROVIDER_NOT_CONFIGURED: 'e-mail não configurado',
  EMAIL_CONNECTION_UNAVAILABLE: 'conta de e-mail indisponível',
  ASSIGNMENT_MEMBER_UNAVAILABLE: 'responsável indisponível',
  ASSIGNMENT_CONFIGURATION_REQUIRED: 'responsável não escolhido',
  ACTION_FAILED: 'falha num bloco',
  ATTEMPTS_EXHAUSTED: 'processamento interrompido várias vezes',
  LEASE_EXPIRED: 'processamento interrompido',
  CANCELED_BY_USER: 'parada por uma pessoa',
  CHECKPOINT_PERSISTENCE_FAILURE: 'falha ao gravar a espera',
  DATABASE_TRANSIENT_FAILURE: 'falha temporária do banco de dados',
  EXECUTION_CONTEXT_FAILURE: 'dados da execução ilegíveis',
  EXECUTION_CANCELED: 'envio cancelado com a execução',
};
export const errorLabel = (code: string) => errorLabels[code] ?? 'erro registrado';
export const localMidnight = (date: string, followingDay = false) => {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day + (followingDay ? 1 : 0)).toISOString();
};
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const deliveriesText = (count: number) =>
  count === 1 ? '1 envio pendente foi cancelado.' : `${count} envios pendentes foram cancelados.`;

/* API anterior à migração 21: parar e repetir somem em todas as telas até recarregar a página. */
export const CONTROLS_UNSUPPORTED =
  'A API em execução ainda não oferece parar e repetir execuções. Reinicie a API (com a migração 21 aplicada).';
let controlsMissing = false;
const controlListeners = new Set<() => void>();
export function markControlsUnsupported() {
  if (controlsMissing) return;
  controlsMissing = true;
  controlListeners.forEach((listener) => listener());
}
export function useControlsSupported() {
  return !useSyncExternalStore(
    (listener) => {
      controlListeners.add(listener);
      return () => {
        controlListeners.delete(listener);
      };
    },
    () => controlsMissing,
    () => false,
  );
}
const isMissingRoute = (error: unknown) => error instanceof ApiError && error.status === 404;
export type Notify = (text: string, tone?: 'ok' | 'error') => void;

/** Texto do resultado de "Parar execuções". */
export function stopManyMessage(result: StopExecutionsResult) {
  const parts = [result.stopped === 1 ? '1 execução parada.' : `${result.stopped} execuções paradas.`];
  if (result.notStopped > 0)
    parts.push(result.notStopped === 1 ? '1 já tinha terminado.' : `${result.notStopped} já tinham terminado.`);
  if (result.canceledDeliveries > 0) parts.push(deliveriesText(result.canceledDeliveries));
  if (result.limitReached) parts.push('Ainda há execuções para parar; repita a ação.');
  return parts.join(' ');
}
export const stoppableTotal = (stoppable?: Partial<Record<StoppableStatus, number>>) =>
  stoppable ? stoppableStatuses.reduce((sum, status) => sum + (stoppable[status] ?? 0), 0) : 0;

/* Busca paginada com atualização automática (lista global, do projeto e do fluxo). */

type SearchData = {
  rows: ExecutionRecord[];
  total: number;
  /** Ausentes na API anterior à migração 21: sem títulos de grupo nem "Parar execuções". */
  inProgressCount?: number;
  stoppable?: Record<StoppableStatus, number>;
  legacy: boolean;
};
/**
 * Consulta `path?query` (busca da API) e, quando a API em execução ainda não tem a busca (404) e
 * `canFallback`, a lista antiga em `legacyPath`. Recarregar não apaga as linhas: elas ficam na tela até a
 * resposta chegar. Com `auto`, consulta a cada 4 s só com a aba visível, sem empilhar chamadas.
 */
export function useExecutionSearch({
  path,
  legacyPath,
  query,
  canFallback,
  enabled,
  auto,
}: {
  path: string;
  legacyPath: string;
  query: string;
  canFallback: boolean;
  enabled: boolean;
  auto: boolean;
}) {
  const [data, setData] = useState<SearchData>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [staleError, setStaleError] = useState('');
  const seq = useRef(0);
  const legacy = useRef(false);
  const load = useCallback(
    async (background = false) => {
      if (!enabled) return;
      const id = ++seq.current;
      if (!background) setLoading(true);
      const legacyLoad = async (): Promise<SearchData> => {
        const rows = await api<ExecutionRecord[]>(legacyPath);
        return { rows, total: rows.length, legacy: true };
      };
      try {
        let next: SearchData;
        if (legacy.current) next = await legacyLoad();
        else
          try {
            const found = await api<ExecutionSearchResult>(`${path}?${query}`);
            next = {
              rows: found.items,
              total: found.total,
              inProgressCount: typeof found.inProgressCount === 'number' ? found.inProgressCount : undefined,
              stoppable: found.stoppable ?? undefined,
              legacy: false,
            };
          } catch (e) {
            if (!(e instanceof ApiError) || e.status !== 404 || !canFallback) throw e;
            legacy.current = true;
            next = await legacyLoad();
          }
        if (id !== seq.current) return;
        setData(next);
        setError('');
        setStaleError('');
      } catch (e) {
        if (id !== seq.current) return;
        // Falha numa atualização automática mantém as linhas e avisa; falha ao pedir mostra o erro.
        if (background) setStaleError((e as Error).message);
        else setError((e as Error).message);
      } finally {
        if (id === seq.current) setLoading(false);
      }
    },
    [path, legacyPath, query, canFallback, enabled],
  );
  useEffect(() => {
    void load();
  }, [load]);
  useVisibleInterval(() => load(true), AUTO_REFRESH_MS, auto && enabled);
  const patchRow = useCallback(
    (item: ExecutionRecord) =>
      setData(
        (current) =>
          current && {
            ...current,
            rows: current.rows.map((row) => (row.id === item.id ? { ...row, ...item } : row)),
          },
      ),
    [],
  );
  return { data, loading, error, staleError, reload: load, patchRow };
}

/** Separa a página 1 em "Em andamento" (a API devolve RUNNING e QUEUED primeiro) e "Histórico". */
export function groupRuns(
  rows: ExecutionRecord[],
  page: number,
  inProgressCount?: number,
): Array<{ title?: string; rows: ExecutionRecord[] }> {
  if (page !== 1 || inProgressCount === undefined) return [{ rows }];
  const running = rows.filter((row) => isInProgressStatus(row.status));
  if (!running.length || running.length === rows.length) return [{ rows }];
  return [
    { title: 'Em andamento', rows: running },
    { title: 'Histórico', rows: rows.filter((row) => !isInProgressStatus(row.status)) },
  ];
}

/** Aviso curto no topo de uma lista; os de sucesso somem sozinhos. */
export function useNotice() {
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'error' }>();
  useEffect(() => {
    if (notice?.tone !== 'ok') return;
    const timer = setTimeout(() => setNotice(undefined), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const notify: Notify = useCallback((text, tone = 'ok') => setNotice({ text, tone }), []);
  const view = notice ? (
    <div className={`vx-runs-notice is-${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      <button type="button" className="icon-btn" aria-label="Fechar aviso" onClick={() => setNotice(undefined)}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  ) : null;
  return { notify, view };
}

/* Parar e repetir uma execução. */

/**
 * Botões "Parar" (QUEUED e RUNNING param direto; SUSPENDED confirma) e "Repetir" (diálogo com a versão).
 * Só aparecem quando a API diz que a sessão pode (`canStop`, `canRetry`); com a API antiga, nunca.
 */
export function ExecutionActions({
  execution,
  detail,
  onStopped,
  onRetried,
  onRefresh,
  onNotice,
}: {
  execution: ExecutionRecord;
  /** Detalhe já carregado (painel e diálogo); sem ele, Repetir busca antes de abrir. */
  detail?: ExecutionDetail;
  onStopped: (result: StopExecutionResult) => void;
  onRetried: (result: RetryExecutionResult) => void;
  onRefresh?: () => void;
  onNotice: Notify;
}) {
  const supported = useControlsSupported();
  const [stopping, setStopping] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busyMessage, setBusyMessage] = useState('');
  const [retryFor, setRetryFor] = useState<ExecutionDetail>();
  const [loadingRetry, setLoadingRetry] = useState(false);
  const unsupported = () => {
    markControlsUnsupported();
    onNotice(CONTROLS_UNSUPPORTED, 'error');
  };
  const stop = async () => {
    setConfirm(false);
    setBusyMessage('');
    setStopping(true);
    try {
      const result = await api<StopExecutionResult>(`/executions/${execution.id}/stop`, {
        method: 'POST',
        body: '{}',
      });
      onStopped(result);
      onNotice(
        result.alreadyStopped
          ? 'A execução já estava parada.'
          : `Execução parada.${result.canceledDeliveries > 0 ? ` ${deliveriesText(result.canceledDeliveries)}` : ''}`,
      );
    } catch (e) {
      if (isMissingRoute(e)) unsupported();
      else if (e instanceof ApiError && e.body.code === 'EXECUTION_NOT_STOPPABLE') {
        const final = typeof e.body.status === 'string' ? statusLabel(e.body.status) : 'já terminada';
        onNotice(`A execução terminou antes de ser parada (${final}).`, 'error');
        onRefresh?.();
      } else if (e instanceof ApiError && e.body.code === 'EXECUTION_BUSY') setBusyMessage(e.message);
      else onNotice((e as Error).message, 'error');
    } finally {
      setStopping(false);
    }
  };
  const openRetry = async () => {
    if (detail?.id === execution.id && detail.retry) {
      setRetryFor(detail);
      return;
    }
    setLoadingRetry(true);
    try {
      const loaded = await api<ExecutionDetail>(`/executions/${execution.id}`);
      if (!loaded.retry) unsupported();
      else setRetryFor(loaded);
    } catch (e) {
      onNotice((e as Error).message, 'error');
    } finally {
      setLoadingRetry(false);
    }
  };
  if (!supported || (!execution.canStop && !execution.canRetry && !busyMessage)) return null;
  const waitingUntil = execution.checkpoints?.filter((c) => c.status === 'WAITING').at(-1)?.resumeAt;
  return (
    <div className="vx-run-actions" role="group" aria-label="Ações da execução">
      {execution.canStop && (
        <Button
          type="button"
          variant="danger"
          className="vx-run-stop"
          disabled={stopping}
          aria-busy={stopping || undefined}
          title={stopping ? 'Esperando a etapa em gravação terminar; pode levar alguns segundos.' : 'Parar esta execução'}
          onClick={() => (execution.status === 'SUSPENDED' ? setConfirm(true) : void stop())}
        >
          {stopping ? (
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
          ) : (
            <CircleStop size={14} aria-hidden="true" />
          )}
          {stopping ? 'Parando…' : 'Parar'}
        </Button>
      )}
      {execution.canRetry && (
        <Button
          type="button"
          className="vx-run-retry"
          disabled={loadingRetry}
          aria-busy={loadingRetry || undefined}
          title="Repetir a partir do bloco com falha"
          onClick={() => void openRetry()}
        >
          {loadingRetry ? (
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
          ) : (
            <RotateCcw size={14} aria-hidden="true" />
          )}
          Repetir
        </Button>
      )}
      {busyMessage && (
        <p className="vx-run-actions-alert" role="alert">
          {busyMessage}
          <button type="button" className="btn" onClick={() => void stop()} disabled={stopping}>
            Tentar de novo
          </button>
        </p>
      )}
      {confirm && (
        <Dialog title="Parar esta execução?" onClose={() => setConfirm(false)}>
          <p className="muted">
            {waitingUntil
              ? `Ela está aguardando até ${new Date(waitingUntil).toLocaleString('pt-BR')}.`
              : 'Ela está aguardando num bloco de espera.'}{' '}
            A continuação será cancelada e envios ainda pendentes dela não sairão.
          </p>
          <div className="dialog-actions">
            <Button type="button" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
            <Button type="button" variant="danger" onClick={() => void stop()}>
              <CircleStop size={15} aria-hidden="true" />
              Parar execução
            </Button>
          </div>
        </Dialog>
      )}
      {retryFor && (
        <RetryDialog
          detail={retryFor}
          onClose={() => setRetryFor(undefined)}
          onUnsupported={() => {
            setRetryFor(undefined);
            unsupported();
          }}
          onRetried={(result) => {
            setRetryFor(undefined);
            onRetried(result);
            onNotice('Repetição criada. Ela entra na fila e aparece nas execuções.');
          }}
        />
      )}
    </div>
  );
}

/** Diálogo "Repetir execução": de onde recomeça, o aviso de efeito externo e a versão do fluxo. */
function RetryDialog({
  detail,
  onClose,
  onRetried,
  onUnsupported,
}: {
  detail: ExecutionDetail;
  onClose: () => void;
  onRetried: (result: RetryExecutionResult) => void;
  onUnsupported: () => void;
}) {
  const baseId = useId();
  const { current, original } = detail.retry;
  const number = (option: RetryOption) => (option.versionNumber != null ? ` (versão ${option.versionNumber})` : '');
  const same = !!current.versionId && current.versionId === original.versionId;
  const single: RetryMode = current.allowed || !original.allowed ? 'current' : 'original';
  const options: Array<{ mode: RetryMode; label: string; option: RetryOption }> = same
    ? [
        {
          mode: single,
          label: `Versão ${(single === 'current' ? current : original).versionNumber ?? ''}`.trim(),
          option: single === 'current' ? current : original,
        },
      ]
    : [
        { mode: 'current', label: `Versão publicada mais recente${number(current)}`, option: current },
        { mode: 'original', label: `Versão original${number(original)}`, option: original },
      ];
  const [mode, setMode] = useState<RetryMode | undefined>(() => options.find((o) => o.option.allowed)?.mode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = detail.failedNodeName;
  const submit = async () => {
    if (!mode || busy) return;
    setBusy(true);
    setError('');
    try {
      onRetried(
        await api<RetryExecutionResult>(`/executions/${detail.id}/retry`, {
          method: 'POST',
          body: JSON.stringify({ mode }),
        }),
      );
    } catch (e) {
      if (isMissingRoute(e)) onUnsupported();
      // 409 e 400 trazem a mensagem pronta do servidor; o diálogo continua aberto.
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Repetir execução" onClose={() => !busy && onClose()}>
      <p className="muted">
        {detail.retryFromStart
          ? 'Recomeça desde o início, com os mesmos dados recebidos.'
          : name
            ? `Recomeça de “${name}” com os dados guardados. Os blocos anteriores não rodam de novo.`
            : 'Recomeça do bloco que falhou, com os dados guardados. Os blocos anteriores não rodam de novo.'}
      </p>
      <p className="vx-retry-warning">
        <TriangleAlert size={15} aria-hidden="true" />
        {detail.retryFromStart || !name
          ? 'Os blocos rodam de novo e podem repetir uma ação externa, como um envio de mensagem ou e-mail.'
          : `O bloco “${name}” roda de novo e pode repetir uma ação externa, como um envio de mensagem ou e-mail.`}
      </p>
      <fieldset className="vx-retry-options">
        <legend>Versão do fluxo</legend>
        {options.map(({ mode: value, label, option }) => (
          <label key={value} className={`vx-retry-option${option.allowed ? '' : ' is-disabled'}`}>
            <input
              type="radio"
              name={`${baseId}-mode`}
              value={value}
              checked={mode === value}
              disabled={!option.allowed || busy}
              aria-describedby={!option.allowed && option.reason ? `${baseId}-${value}` : undefined}
              onChange={() => setMode(value)}
            />
            <span>{label}</span>
            {!option.allowed && option.reason && <small id={`${baseId}-${value}`}>{option.reason}</small>}
          </label>
        ))}
      </fieldset>
      {error && (
        <div className="validation-errors" role="alert">
          {error}
        </div>
      )}
      <div className="dialog-actions">
        <Button type="button" onClick={onClose} disabled={busy}>
          Cancelar
        </Button>
        <Button type="button" variant="primary" disabled={!mode || busy} onClick={() => void submit()}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <RotateCcw size={15} />}
          Repetir execução
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * "Parar execuções": uma caixa por estado com a contagem (Aguardando desmarcado por padrão: esperas de dias
 * podem ser intencionais), os filtros aplicados em texto e a parada em lote pelos mesmos filtros da lista.
 */
export function StopManyDialog({
  stoppable,
  filters,
  filterText,
  statusFilter,
  onClose,
  onDone,
  onNotice,
}: {
  stoppable: Record<StoppableStatus, number>;
  filters: Omit<StopExecutionsRequest, 'statuses'>;
  filterText: string[];
  /** Filtro de estado da lista: com um estado parável, só ele entra. */
  statusFilter?: string;
  onClose: () => void;
  onDone: (result: StopExecutionsResult) => void;
  onNotice: Notify;
}) {
  const shown: StoppableStatus[] =
    statusFilter && (stoppableStatuses as readonly string[]).includes(statusFilter)
      ? [statusFilter as StoppableStatus]
      : [...stoppableStatuses];
  const [checked, setChecked] = useState<Record<StoppableStatus, boolean>>(() => ({
    QUEUED: true,
    RUNNING: true,
    SUSPENDED: shown.length === 1,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const chosen = shown.filter((status) => checked[status] && (stoppable[status] ?? 0) > 0);
  const count = chosen.reduce((sum, status) => sum + (stoppable[status] ?? 0), 0);
  const submit = async () => {
    if (!count || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<StopExecutionsResult>('/executions/stop', {
        method: 'POST',
        body: JSON.stringify({ ...filters, statuses: chosen }),
      });
      onDone(result);
      onNotice(stopManyMessage(result), result.limitReached ? 'error' : 'ok');
    } catch (e) {
      if (isMissingRoute(e)) {
        markControlsUnsupported();
        onNotice(CONTROLS_UNSUPPORTED, 'error');
        onClose();
      } else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Parar execuções" onClose={() => !busy && onClose()}>
      <p className="muted">
        Escolha quais execuções parar. Paradas viram “Cancelada”, os blocos seguintes não rodam e envios ainda
        pendentes delas não saem.
      </p>
      <fieldset className="vx-stop-options">
        <legend>Estados</legend>
        {shown.map((status) => (
          <label key={status} className={(stoppable[status] ?? 0) === 0 ? 'is-disabled' : undefined}>
            <input
              type="checkbox"
              checked={checked[status] && (stoppable[status] ?? 0) > 0}
              disabled={busy || (stoppable[status] ?? 0) === 0}
              onChange={(event) => setChecked((current) => ({ ...current, [status]: event.target.checked }))}
            />
            {statusLabel(status)} ({stoppable[status] ?? 0})
            {status === 'SUSPENDED' && <small>Esperas longas podem ser intencionais.</small>}
          </label>
        ))}
      </fieldset>
      <div className="vx-stop-filters">
        <strong>Filtros aplicados</strong>
        <ul>
          {filterText.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
      {error && (
        <div className="validation-errors" role="alert">
          {error}
        </div>
      )}
      <div className="dialog-actions">
        <Button type="button" onClick={onClose} disabled={busy}>
          Cancelar
        </Button>
        <Button type="button" variant="danger" disabled={!count || busy} onClick={() => void submit()}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <CircleStop size={15} />}
          Parar {plural(count, 'execução', 'execuções')}
        </Button>
      </div>
    </Dialog>
  );
}

/** Texto dos filtros para o diálogo de parar em lote. */
export function describeFilters({
  flowName,
  scope,
  fromDate,
  toDate,
  status,
}: {
  flowName?: string;
  scope: string;
  fromDate?: string;
  toDate?: string;
  status?: string;
}) {
  const day = (value: string) => new Date(`${value}T00:00:00`).toLocaleDateString('pt-BR');
  return [
    flowName ? `Fluxo: “${flowName}”` : scope,
    fromDate || toDate
      ? `Período: ${fromDate ? `de ${day(fromDate)}` : 'desde o início'} ${toDate ? `até ${day(toDate)}` : 'até hoje'}`
      : 'Período: qualquer data',
    ...(status ? [`Estado: ${statusLabel(status)}`] : []),
  ];
}

/**
 * Aba Execuções do fluxo: busca paginada no servidor (GET /executions/search com o filtro do fluxo), com
 * estado e período no fuso do navegador, atualização automática e as ações Parar e Repetir. Escolher uma
 * execução volta ao Editor com ela no canvas.
 */
export function WorkflowRuns({
  workflowId,
  workflowName,
  versions,
  selectedId,
  role,
  onPick,
}: {
  workflowId: string;
  workflowName?: string;
  versions: VersionInfo[];
  selectedId?: string;
  role: string;
  onPick: (row: ExecutionRecord) => void;
}) {
  const baseId = useId();
  const [status, setStatus] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const [auto, setAuto] = useState(true);
  const [stopMany, setStopMany] = useState(false);
  const [highlight, setHighlight] = useState<string>();
  const supported = useControlsSupported();
  const { notify, view: noticeView } = useNotice();
  const invalidDates = Boolean(fromDate && toDate && fromDate > toDate);
  const filtered = Boolean(status || fromDate || toDate);
  const query = useMemo(() => {
    const params = new URLSearchParams({ page: String(page), workflowId });
    if (status) params.set('status', status);
    if (fromDate) params.set('from', localMidnight(fromDate));
    if (toDate) params.set('until', localMidnight(toDate, true));
    return params.toString();
  }, [page, workflowId, status, fromDate, toDate]);
  const search = useExecutionSearch({
    path: '/executions/search',
    legacyPath: `/workflows/${workflowId}/executions`,
    query,
    // API em execução sem a consulta nova: mostra as 50 mais recentes deste fluxo, sem filtros.
    canFallback: !filtered && page === 1,
    enabled: !invalidDates,
    auto,
  });
  const { data, loading, error, staleError, reload, patchRow } = search;
  const legacy = !!data?.legacy;
  const rows = data?.rows;
  const total = data?.total ?? 0;
  // Página que deixou de existir (execuções removidas por outro filtro): volta para a última.
  useEffect(() => {
    if (data && !data.legacy && page > 1 && !data.rows.length && data.total > 0)
      setPage(Math.ceil(data.total / PAGE_SIZE));
  }, [data, page]);
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(undefined), 8000);
    return () => clearTimeout(timer);
  }, [highlight]);

  const change = useCallback((setter: (value: string) => void, value: string) => {
    setter(value);
    setPage(1);
  }, []);
  const versionLabel = (id?: string | null) => {
    const found = versions.find((v) => v.id === id);
    return found ? `versão ${found.number}` : id ? 'versão anterior' : '';
  };
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const canControl = role === 'owner' || role === 'editor';
  const pending = stoppableTotal(data?.stoppable);
  const range = {
    from: fromDate ? localMidnight(fromDate) : undefined,
    until: toDate ? localMidnight(toDate, true) : undefined,
  };

  return (
    <section className="vx-flow-runs" aria-labelledby="flow-runs-title">
      <div className="vx-flow-runs-head">
        <div>
          <h2 id="flow-runs-title">Execuções deste fluxo</h2>
          <p>
            Em andamento primeiro, depois das mais recentes para as mais antigas. Escolha uma para vê-la no canvas.
          </p>
        </div>
        <div className="vx-runs-tools">
          <label className="vx-auto-refresh">
            <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
            Atualizar automaticamente
          </label>
          <Button onClick={() => void reload()} disabled={loading} aria-label="Atualizar execuções">
            {loading ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            Atualizar
          </Button>
          {supported && canControl && !legacy && pending > 0 && (
            <Button variant="danger" onClick={() => setStopMany(true)}>
              <CircleStop size={14} aria-hidden="true" />
              Parar execuções ({pending})
            </Button>
          )}
        </div>
      </div>
      <div className="execution-filters" role="group" aria-label="Filtros das execuções do fluxo">
        <label>
          Estado
          <select value={status} disabled={legacy} onChange={(e) => change(setStatus, e.target.value)}>
            <option value="">Todos os estados</option>
            {executionStatuses.map((value) => (
              <option key={value} value={value}>
                {statusLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          De
          <input
            type="date"
            value={fromDate}
            disabled={legacy}
            onChange={(e) => change(setFromDate, e.target.value)}
          />
        </label>
        <label>
          Até
          <input type="date" value={toDate} disabled={legacy} onChange={(e) => change(setToDate, e.target.value)} />
        </label>
        <button
          type="button"
          className="btn"
          disabled={legacy || !filtered}
          onClick={() => {
            setStatus('');
            setFromDate('');
            setToDate('');
            setPage(1);
          }}
        >
          Limpar filtros
        </button>
        <p>Datas no fuso deste computador.</p>
        {invalidDates && <p role="alert">A data inicial deve ser anterior ou igual à data final.</p>}
        {legacy && (
          <p role="status">
            A API em execução ainda não oferece filtros e paginação. Reinicie a API para ativá-los; esta lista
            mostra até 50 execuções.
          </p>
        )}
      </div>
      {noticeView}
      {staleError && !error && (
        <p className="vx-runs-stale" role="status">
          Não foi possível atualizar agora ({staleError}). As execuções abaixo podem estar desatualizadas.
        </p>
      )}
      {invalidDates ? null : error ? (
        <div className="validation-errors vx-flow-runs-error" role="alert">
          <span>Não foi possível carregar as execuções: {error}</span>
          <Button onClick={() => void reload()}>Tentar novamente</Button>
        </div>
      ) : !rows ? (
        <p role="status" className="vx-flow-runs-status">
          <LoaderCircle size={15} className="spin" aria-hidden="true" /> Carregando execuções…
        </p>
      ) : rows.length ? (
        groupRuns(rows, page, data?.inProgressCount).map((group) => (
          <div className="vx-runs-group" key={group.title ?? 'todas'}>
            {group.title && <h3 className="vx-runs-group-title">{group.title}</h3>}
            <ul className="vx-flow-runs-list" aria-busy={loading || undefined}>
              {group.rows.map((row) => (
                <li key={row.id} className={highlight === row.id ? 'is-new' : undefined}>
                  <div className={`vx-flow-run${selectedId === row.id ? ' is-selected' : ''}`}>
                    <button
                      type="button"
                      className="vx-flow-run-pick"
                      aria-current={selectedId === row.id || undefined}
                      aria-describedby={`${baseId}-${row.id}`}
                      onClick={() => onPick(row)}
                    >
                      <span className="vx-flow-run-state">
                        <StatusBadge status={row.status} describe={false} />
                        <RetryTags execution={row} />
                      </span>
                      <span className="vx-flow-run-main">
                        <strong>{row.leadSummary?.name ?? 'Lead sem nome'}</strong>
                        <small className="vx-run-meta">
                          <span>{new Date(row.createdAt).toLocaleString('pt-BR')}</span>
                          {row.versionId && <span>{versionLabel(row.versionId)}</span>}
                          <span>{row.stepsCount ?? row.steps?.length ?? 0} etapas</span>
                          <ExecutionDuration execution={row} />
                          {row.errorCode && <span>{errorLabel(row.errorCode)}</span>}
                        </small>
                      </span>
                      <span className="vx-flow-run-open">
                        Ver no editor <ArrowRight size={13} aria-hidden="true" />
                      </span>
                    </button>
                    <span id={`${baseId}-${row.id}`} hidden>
                      {statusHint(row.status)}
                    </span>
                    <ExecutionActions
                      execution={row}
                      onStopped={(result) => {
                        patchRow(result.execution);
                        void reload(true);
                      }}
                      onRetried={(result) => {
                        setHighlight(result.execution.id);
                        if (page !== 1) setPage(1);
                        else void reload(true);
                      }}
                      onRefresh={() => void reload(true)}
                      onNotice={notify}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))
      ) : (
        <div className="empty-state">
          <Zap size={30} aria-hidden="true" />
          <h3>{filtered ? 'Nenhuma execução encontrada' : 'Nenhuma execução deste fluxo ainda'}</h3>
          <p>
            {filtered
              ? 'Altere ou limpe os filtros para consultar outros períodos e estados.'
              : 'Com o fluxo ativo e publicado, um lead pela API, um webhook ou uma mensagem de WhatsApp roteada criam execuções aqui.'}
          </p>
        </div>
      )}
      {!legacy && !error && !invalidDates && total > 0 && (
        <nav className="execution-pagination" aria-label="Páginas de execuções do fluxo">
          <span>
            {total} {total === 1 ? 'execução' : 'execuções'} · Página {page} de {pages}
          </span>
          <Button disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>
            Anterior
          </Button>
          <Button disabled={page >= pages || loading} onClick={() => setPage((value) => value + 1)}>
            Próxima
          </Button>
        </nav>
      )}
      {stopMany && data?.stoppable && (
        <StopManyDialog
          stoppable={data.stoppable}
          filters={{ workflowId, ...range }}
          filterText={describeFilters({ flowName: workflowName, scope: 'Este fluxo', fromDate, toDate, status })}
          statusFilter={status}
          onClose={() => setStopMany(false)}
          onDone={() => {
            setStopMany(false);
            void reload(true);
          }}
          onNotice={notify}
        />
      )}
    </section>
  );
}
