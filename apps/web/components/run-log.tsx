'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import {
  api,
  ApiError,
  type ExecutionDetail,
  type ExecutionRecord,
  type RetryExecutionResult,
} from '@/lib/api';
import { Dialog, useVisibleInterval } from './ui';
import { ExecutionLogs, detailPollMs } from './execution-logs';
import { ExecutionActions, errorLabel, useNotice } from './workflow-runs';

/**
 * Detalhe de uma execução (GET /executions/:id), consultado de novo enquanto ela anda: 2 s na fila ou
 * em andamento, 15 s aguardando (2 s perto da data de continuar); terminada, para. Pausa com a aba oculta.
 * Sem o detalhe (API antiga, outra empresa ou falha), quem usa continua com o item da lista (`fallback`).
 */
export function useExecutionDetail(id: string | undefined, fallback?: ExecutionRecord) {
  const [state, setState] = useState<{ id?: string; detail?: ExecutionDetail; missing?: boolean }>({});
  const latest = useRef(id);
  latest.current = id;
  const load = useCallback(async () => {
    if (!id) return;
    try {
      const detail = await api<ExecutionDetail>(`/executions/${id}`);
      if (latest.current === id) setState({ id, detail });
    } catch (e) {
      if (latest.current !== id) return;
      if (e instanceof ApiError && e.status === 404) setState({ id, missing: true });
      // Outras falhas: mantém o que já havia e tenta de novo no próximo ciclo.
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  const current = state.id === id ? state : {};
  const ms = detailPollMs(current.detail ?? fallback);
  useVisibleInterval(load, ms || 60000, !!id && ms > 0 && !current.missing);
  return { detail: current.detail, missing: !!current.missing, reload: load };
}

/**
 * Diálogo "Consultar resultado" de uma execução real: busca o detalhe pelo id e mostra a mesma visão do
 * painel de logs, com Parar e Repetir. "Ver original" e "Ver repetição" trocam a execução exibida.
 */
export function ExecutionResultDialog({
  initial,
  onClose,
  onChanged,
  onRetried,
}: {
  initial: ExecutionRecord;
  onClose: () => void;
  /** Depois de parar: a lista recarrega. */
  onChanged?: () => void;
  /** Depois de repetir: a lista recarrega e destaca a nova linha. */
  onRetried?: (result: RetryExecutionResult) => void;
}) {
  const [id, setId] = useState(initial.id);
  const { notify, view } = useNotice();
  const fallback = id === initial.id ? initial : undefined;
  const { detail, reload } = useExecutionDetail(id, fallback);
  const execution = detail ?? fallback;
  return (
    <Dialog title={`Execução real · ${execution?.leadSummary?.name || id}`} wide onClose={onClose}>
      {execution ? (
        <ExecutionLogs
          variant="dialog"
          execution={execution}
          reason={execution.errorCode ? errorLabel(execution.errorCode) : undefined}
          versionLabel={detail?.version ? `versão ${detail.version.number}` : undefined}
          notice={view}
          onShowExecution={setId}
          actions={
            <ExecutionActions
              execution={execution}
              detail={detail}
              onStopped={() => {
                void reload();
                onChanged?.();
              }}
              onRetried={(result) => {
                onRetried?.(result);
                setId(result.execution.id);
              }}
              onRefresh={() => void reload()}
              onNotice={notify}
            />
          }
        />
      ) : (
        <p role="status" className="vx-flow-runs-status">
          <LoaderCircle size={15} className="spin" aria-hidden="true" /> Carregando a execução…
        </p>
      )}
    </Dialog>
  );
}
