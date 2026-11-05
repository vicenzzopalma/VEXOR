'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { SystemOptOutRunsCard } from './system-opt-out';
import Link from 'next/link';
import {
  ArrowRight,
  CircleStop,
  Clock3,
  GitBranch,
  History,
  LoaderCircle,
  Plus,
  Search,
  Workflow,
  Zap,
  Users,
  UserCheck,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { executionStatuses } from '@eimax/workflow-schema';
import {
  api,
  ApiError,
  type Run,
  type ExecutionRecord,
  type LeadRecord,
  type ProjectRecord,
  type ProjectWorkflow,
  type RetryExecutionResult,
} from '@/lib/api';
import { Button, Dialog, Loading } from './ui';
import { ExecutionResultDialog } from './run-log';
import { ExecutionDuration, ExecutionLogs, RetryTags, StatusBadge, statusLabel, stepState } from './execution-logs';
import {
  ExecutionActions,
  StopManyDialog,
  describeFilters,
  errorLabel,
  groupRuns,
  localMidnight,
  stoppableTotal,
  useControlsSupported,
  useExecutionSearch,
  useNotice,
} from './workflow-runs';

type Process = {
  id: string;
  name: string;
  nodeCount: number;
  updatedAt: string;
  revision: number;
  archivedAt?: string | null;
  versions: number;
  simulations: number;
};

export function ProcessList() {
  const [rows, setRows] = useState<Process[]>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    api<Process[]>('/workflows')
      .then(setRows)
      .catch((e) => setError(e.message));
  }, []);
  if (!rows && !error) return <Loading />;
  const filtered = rows?.filter((r) => r.name.toLowerCase().includes(search.toLowerCase())) ?? [];
  return (
    <main className="listing-page">
      <div className="listing-heading">
        <div>
          <div className="eyebrow">Seu espaço de criação</div>
          <h1>Meus processos</h1>
          <p>Pequenas conexões. Grandes possibilidades para sua operação.</p>
        </div>
        <Link href="/templates" className="btn btn-primary">
          <Plus size={15} />
          Criar processo
        </Link>
      </div>
      <div className="listing-search">
        <Search size={16} />
        <input
          aria-label="Buscar processos"
          placeholder="Encontre seu processo…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {error && (
        <div className="validation-errors" role="alert">
          {error}
          <Button onClick={() => location.reload()}>Tentar novamente</Button>
        </div>
      )}
      {filtered.length ? (
        <div className="table-overflow">
          <table className="process-table">
            <thead>
              <tr>
                <th>Processo</th>
                <th>Blocos</th>
                <th>Publicações</th>
                <th>Simulações</th>
                <th>Última alteração</th>
                <th>
                  <span className="sr-only">Abrir</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => (
                <tr key={row.id}>
                  <td>
                    <Link href={`/editor/${row.id}`}>
                      <span className="table-icon">
                        <Workflow size={19} />
                      </span>
                      {row.name}
                    </Link>
                  </td>
                  <td>{row.nodeCount}</td>
                  <td>{row.archivedAt ? 'Arquivado' : row.versions ? `v${row.versions}` : 'Rascunho'}</td>
                  <td>{row.simulations}</td>
                  <td>
                    {new Date(row.updatedAt).toLocaleString('pt-BR', {
                      day: '2-digit',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </td>
                  <td>
                    <Link className="btn" href={`/editor/${row.id}`}>
                      Abrir editor <ArrowRight size={12} />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !error && (
          <div className="empty-state">
            <Search size={30} />
            <h3>Nenhum processo encontrado</h3>
            <p>Experimente outra busca ou comece com um modelo.</p>
          </div>
        )
      )}
    </main>
  );
}

function Preview() {
  return (
    <div className="template-preview" aria-label="Prévia do processo SDR">
      <svg viewBox="0 0 300 180" role="img">
        <title>Um gatilho e uma condição com dois caminhos</title>
        <path
          className="preview-path"
          d="M150 33V58 M150 84V98 Q150 105 140 105H85Q75 105 75 115V127 M150 84V98 Q150 105 160 105H215Q225 105 225 115V127 M75 150V176"
        />
        <rect className="preview-node" x="112" y="10" width="76" height="26" rx="5" />
        <circle cx="123" cy="23" r="4" fill="#88bba4" />
        <rect x="133" y="20" width="42" height="4" rx="2" fill="#ece7f3" />
        <rect className="preview-node" x="109" y="59" width="82" height="27" rx="5" />
        <circle cx="121" cy="72" r="4" fill="#d6bb76" />
        <rect x="131" y="70" width="46" height="4" rx="2" fill="#ece7f3" />
        <rect className="preview-node" x="36" y="125" width="80" height="27" rx="5" />
        <circle cx="48" cy="138" r="4" fill="#8ba5d0" />
        <rect x="58" y="136" width="44" height="4" rx="2" fill="#ece7f3" />
        <rect className="preview-node" x="185" y="125" width="80" height="27" rx="5" />
        <circle cx="197" cy="138" r="4" fill="#b19bd5" />
        <rect x="207" y="136" width="44" height="4" rx="2" fill="#ece7f3" />
      </svg>
    </div>
  );
}

export function TemplateList() {
  const router = useRouter();
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('Meu processo SDR');
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectId, setProjectId] = useState('');
  const [dialog, setDialog] = useState(false);
  useEffect(() => {
    api<ProjectRecord[]>('/projects')
      .then((rows) => {
        const active = rows.filter((p) => !p.archivedAt);
        setProjects(active);
        setProjectId(active.find((p) => p.name === 'Geral')?.id ?? active[0]?.id ?? '');
      })
      .catch((e) => setError(e.message));
  }, []);
  const create = async () => {
    setCreating(true);
    try {
      const row = await api<{ id: string }>(`/projects/${projectId}/workflows`, {
        method: 'POST',
        body: JSON.stringify({ template: 'sdr', name }),
      });
      router.push(`/editor/${row.id}`);
    } catch (e) {
      setError((e as Error).message);
      setCreating(false);
    }
  };
  const visible = 'qualificação de leads sdr comercial vendas'.includes(search.toLowerCase());
  return (
    <main className="listing-page">
      <div className="listing-heading">
        <div>
          <div className="eyebrow">Um começo inteligente</div>
          <h1>Biblioteca de modelos</h1>
          <p>Seu próximo processo não precisa começar do zero.</p>
        </div>
        <Link href="/processos" className="btn">
          Meus processos <ArrowRight size={13} />
        </Link>
      </div>
      <section className="templates-banner">
        <h2>
          Menos tarefas repetitivas.
          <br />
          <span>Mais oportunidades.</span>
        </h2>
        <p>Escolha um modelo, personalize os detalhes e encontre o melhor caminho para cada lead.</p>
        <Workflow aria-hidden="true" />
      </section>
      <div className="listing-search">
        <Search size={16} />
        <input
          aria-label="Buscar modelos"
          placeholder="Buscar por objetivo ou processo…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div className="template-grid">
        {visible && (
          <article className="template-card">
            <Preview />
            <h3>Qualificação de leads</h3>
            <p>Receba uma oportunidade, avalie o orçamento e direcione cada lead para o próximo passo.</p>
            <div className="template-meta">
              <GitBranch size={13} />6 blocos · SDR<span>Pronto para personalizar</span>
            </div>
            <Button variant="primary" onClick={() => setDialog(true)}>
              Usar este modelo <ArrowRight size={14} />
            </Button>
          </article>
        )}
      </div>
      {!visible && (
        <div className="empty-state">
          <Search size={28} />
          <h3>Nenhum modelo encontrado</h3>
          <p>Tente buscar por SDR ou qualificação.</p>
        </div>
      )}
      <p className="template-notice">
        Novos modelos de vendas e atendimento serão adicionados nas próximas fases.
      </p>
      {dialog && (
        <Dialog title="Dê um nome ao seu processo" onClose={() => !creating && setDialog(false)}>
          <p className="muted">
            Uma nova cópia será salva no seu espaço. Todos os blocos podem ser personalizados.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              create();
            }}
          >
            <label className="field" style={{ marginTop: 20 }}>
              Projeto
              <select required value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">Selecione um projeto ativo</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {!projects.length && (
              <p>
                Crie um <Link href="/">novo projeto</Link> antes de usar este modelo.
              </p>
            )}
            <label className="field" style={{ marginTop: 20 }}>
              Nome do processo
              <input
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {error && (
              <p className="validation-errors" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <Button type="button" onClick={() => setDialog(false)} disabled={creating}>
                Cancelar
              </Button>
              <Button variant="primary" disabled={creating || !name.trim() || !projectId}>
                {creating ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}Criar e
                personalizar
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </main>
  );
}

export function RunList({ projectId }: { projectId?: string } = {}) {
  const Container = projectId ? 'section' : 'main';
  const [tab, setTab] = useState<'real' | 'simulation'>('real');
  const [simRuns, setSimRuns] = useState<Run[]>();
  const [simError, setSimError] = useState('');
  const [selectedReal, setSelectedReal] = useState<ExecutionRecord>();
  const [selectedSim, setSelectedSim] = useState<Run>();
  const [flows, setFlows] = useState<ProjectWorkflow[]>([]);
  const [flowError, setFlowError] = useState('');
  const [role, setRole] = useState('viewer');
  const [workflowId, setWorkflowId] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const [auto, setAuto] = useState(true);
  const [stopMany, setStopMany] = useState(false);
  const [highlight, setHighlight] = useState<string>();
  const supported = useControlsSupported();
  const { notify, view: noticeView } = useNotice();
  const invalidDates = Boolean(fromDate && toDate && fromDate > toDate);
  const filtered = Boolean(workflowId || statusFilter || fromDate || toDate);

  useEffect(() => {
    let active = true;
    api<ProjectWorkflow[]>(projectId ? `/projects/${projectId}/workflows` : '/workflows')
      .then((rows) => {
        if (active) {
          setFlows(rows);
          setFlowError('');
        }
      })
      .catch(() => {
        if (active) setFlowError('Não foi possível carregar os fluxos. Recarregue a página.');
      });
    // Papel da sessão: só proprietário e editor param execuções em lote.
    api<{ role: string }>('/me')
      .then((me) => {
        if (active) setRole(me.role);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId]);

  const root = projectId ? `/projects/${projectId}/executions` : '/executions';
  const range = useMemo(
    () => ({
      from: fromDate ? localMidnight(fromDate) : undefined,
      until: toDate ? localMidnight(toDate, true) : undefined,
    }),
    [fromDate, toDate],
  );
  const query = useMemo(() => {
    const params = new URLSearchParams({ page: String(page) });
    if (workflowId) params.set('workflowId', workflowId);
    if (statusFilter) params.set('status', statusFilter);
    if (range.from) params.set('from', range.from);
    if (range.until) params.set('until', range.until);
    return params.toString();
  }, [page, workflowId, statusFilter, range]);
  const { data, loading, error, staleError, reload, patchRow } = useExecutionSearch({
    path: `${root}/search`,
    // API em execução sem a busca nova: as 50 mais recentes, sem filtros.
    legacyPath: root,
    query,
    canFallback: true,
    enabled: tab === 'real' && !invalidDates,
    auto,
  });
  const legacy = !!data?.legacy;
  useEffect(() => {
    if (!legacy) return;
    setWorkflowId('');
    setStatusFilter('');
    setFromDate('');
    setToDate('');
    setPage(1);
  }, [legacy]);
  // Página que deixou de existir (execuções removidas por outro filtro): volta para a última.
  useEffect(() => {
    if (data && !data.legacy && page > 1 && !data.rows.length && data.total > 0)
      setPage(Math.ceil(data.total / 20));
  }, [data, page]);
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(undefined), 8000);
    return () => clearTimeout(timer);
  }, [highlight]);
  useEffect(() => {
    if (tab !== 'simulation') return;
    let active = true;
    api<Run[]>(projectId ? `/projects/${projectId}/simulations` : '/simulations')
      .then((rows) => {
        if (!active) return;
        setSimRuns(rows);
        setSimError('');
      })
      .catch((e) => {
        if (active) setSimError((e as Error).message);
      });
    return () => {
      active = false;
    };
  }, [tab, projectId]);

  if (tab === 'real' ? !data && !error && !invalidDates : !simRuns && !simError) return <Loading />;
  const flowName = (id: string) => flows.find((flow) => flow.id === id)?.name;
  const pending = stoppableTotal(data?.stoppable);
  const canControl = role === 'owner' || role === 'editor';
  const total = data?.total ?? 0;
  const afterRetry = (result: RetryExecutionResult) => {
    setHighlight(result.execution.id);
    if (page !== 1) setPage(1);
    else void reload(true);
  };

  return (
    <Container className="listing-page">
      <div className="listing-heading">
        <div>
          <div className="eyebrow">
            {tab === 'real' ? 'Operação em tempo real' : 'Cada passo, com clareza'}
          </div>
          <h1>{tab === 'real' ? 'Histórico de execuções reais' : 'Histórico de simulações'}</h1>
          <p>
            {tab === 'real'
              ? 'Execuções realizadas pelo motor e persistidas no PostgreSQL com SDR e notificações.'
              : 'Resultados simulados no servidor. Nenhuma ação externa foi enviada.'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <Link href="/leads" className="btn">
            Ver leads <ArrowRight size={14} />
          </Link>
          <Link href={projectId ? `/projetos/${projectId}` : '/'} className="btn">
            Ver processos <ArrowRight size={14} />
          </Link>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '24px' }}>
        <button
          className={`btn ${tab === 'real' ? 'btn-primary' : ''}`}
          onClick={() => setTab('real')}
          style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
        >
          <Zap size={15} />
          Execuções Reais
        </button>
        <button
          className={`btn ${tab === 'simulation' ? 'btn-primary' : ''}`}
          onClick={() => setTab('simulation')}
          style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
        >
          <History size={15} />
          Simulações
        </button>
      </div>
      {tab === 'real' && <SystemOptOutRunsCard projectId={projectId} />}

      {tab === 'real' && (
        <div className="execution-filters" aria-label="Filtros de execuções">
          <label>
            Fluxo
            <select
              value={workflowId}
              disabled={legacy || !!flowError}
              onChange={(e) => {
                setWorkflowId(e.target.value);
                setPage(1);
              }}
            >
              <option value="">Todos os fluxos</option>
              {flows.map((flow) => (
                <option key={flow.id} value={flow.id}>
                  {flow.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Estado
            <select
              value={statusFilter}
              disabled={legacy}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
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
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            Até
            <input
              type="date"
              value={toDate}
              disabled={legacy}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <button
            className="btn"
            disabled={legacy || !filtered}
            onClick={() => {
              setWorkflowId('');
              setStatusFilter('');
              setFromDate('');
              setToDate('');
              setPage(1);
            }}
          >
            Limpar filtros
          </button>
          <p>Datas no fuso deste computador. O cartão SAIR abre o próprio histórico.</p>
          {flowError && <p role="status">{flowError}</p>}
          {invalidDates && <p role="alert">A data inicial deve ser anterior ou igual à data final.</p>}
          {legacy && (
            <p role="status">
              A API em execução ainda não oferece filtros e paginação. Reinicie a API para ativá-los; esta
              lista mostra até 50 registros.
            </p>
          )}
        </div>
      )}

      {tab === 'real' && (
        <div className="vx-runs-toolbar">
          <label className="vx-auto-refresh">
            <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
            Atualizar automaticamente
          </label>
          {loading && (
            <span className="vx-runs-loading" role="status">
              <LoaderCircle size={13} className="spin" aria-hidden="true" /> Atualizando…
            </span>
          )}
          {supported && canControl && !legacy && pending > 0 && (
            <Button variant="danger" onClick={() => setStopMany(true)}>
              <CircleStop size={14} aria-hidden="true" />
              Parar execuções ({pending})
            </Button>
          )}
        </div>
      )}
      {tab === 'real' && noticeView}
      {tab === 'real' && staleError && !error && (
        <p className="vx-runs-stale" role="status">
          Não foi possível atualizar agora ({staleError}). As execuções abaixo podem estar desatualizadas.
        </p>
      )}

      {(tab === 'real' ? error : simError) && (
        <div className="validation-errors" role="alert">
          {tab === 'real' ? error : simError}
        </div>
      )}

      {tab === 'real' ? (
        error || invalidDates ? null : data?.rows.length ? (
          groupRuns(data.rows, page, data.inProgressCount).map((group) => (
            <div className="vx-runs-group" key={group.title ?? 'todas'}>
              {group.title && <h3 className="vx-runs-group-title">{group.title}</h3>}
              <div className="runs-list" aria-busy={loading || undefined}>
                {group.rows.map((row) => {
                  const name = flowName(row.workflowId);
                  return (
                    <article className={`run-card vx-run-card${highlight === row.id ? ' is-new' : ''}`} key={row.id}>
                      <span className="table-icon" style={{ color: '#7c3aed' }}>
                        <Zap size={18} />
                      </span>
                      <div className="vx-run-card-main">
                        <h3>
                          {row.leadSummary
                            ? `${row.leadSummary.name} (${row.leadSummary.company})`
                            : name || row.id}
                        </h3>
                        <p className="vx-run-meta">
                          {row.leadSummary && name && <span>{name}</span>}
                          <span>{new Date(row.createdAt).toLocaleString('pt-BR')}</span>
                          <ExecutionDuration execution={row} />
                          <span>
                            {(row.steps ?? []).filter((s) => stepState(s.status) === 'success').length} etapas
                            concluídas
                          </span>
                          <span>
                            {row.leadSummary?.assignedTo ? `SDR: ${row.leadSummary.assignedTo}` : 'Sem atribuição'}
                          </span>
                          {row.errorCode && <span>{errorLabel(row.errorCode)}</span>}
                        </p>
                      </div>
                      <span className="vx-run-card-state">
                        <StatusBadge status={row.status} />
                        <RetryTags execution={row} />
                      </span>
                      <div className="vx-run-card-actions">
                        <ExecutionActions
                          execution={row}
                          onStopped={(result) => {
                            patchRow(result.execution);
                            void reload(true);
                          }}
                          onRetried={afterRetry}
                          onRefresh={() => void reload(true)}
                          onNotice={notify}
                        />
                        <Button onClick={() => setSelectedReal(row)}>
                          Consultar resultado <ArrowRight size={12} />
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ))
        ) : (
          <div className="empty-state">
            <Zap size={32} />
            <h3>{filtered ? 'Nenhuma execução encontrada' : 'Nenhuma execução real registrada'}</h3>
            <p>
              {filtered
                ? 'Altere ou limpe os filtros para consultar outros resultados.'
                : 'Envie um lead por webhook ou execute um teste real do processo publicado.'}
            </p>
          </div>
        )
      ) : simRuns?.length ? (
        <div className="runs-list">
          {simRuns.map((row) => (
            <article className="run-card" key={row.id}>
              <span className="table-icon">
                <History size={18} />
              </span>
              <div>
                <h3>{row.workflowName}</h3>
                <p>
                  {new Date(row.createdAt).toLocaleString('pt-BR')} ·{' '}
                  {row.steps.filter((s) => s.status === 'success').length} etapas concluídas
                </p>
              </div>
              <span className="success-pill">
                {row.status !== 'success'
                  ? 'Falha'
                  : row.targetNodeId
                    ? row.reachedTarget
                      ? 'Parcial: até um bloco'
                      : 'Parcial: bloco não alcançado'
                    : 'Concluída'}
              </span>
              <Button onClick={() => setSelectedSim(row)}>
                Consultar resultado <ArrowRight size={12} />
              </Button>
            </article>
          ))}
        </div>
      ) : (
        !simError && (
          <div className="empty-state">
            <Clock3 size={32} />
            <h3>A história do seu processo começa com um teste</h3>
            <p>Abra o editor e simule um lead. O resultado de cada etapa ficará disponível aqui.</p>
            <Link href="/editor/starter-sdr" className="btn btn-primary">
              Abrir editor
            </Link>
          </div>
        )
      )}

      {tab === 'real' && !legacy && !invalidDates && !error && (
        <nav className="execution-pagination" aria-label="Páginas de execuções">
          <span>
            {total} {total === 1 ? 'execução' : 'execuções'} · Página {page} de {Math.max(1, Math.ceil(total / 20))}
          </span>
          <Button disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>
            Anterior
          </Button>
          <Button disabled={page * 20 >= total || loading} onClick={() => setPage((value) => value + 1)}>
            Próxima
          </Button>
        </nav>
      )}

      {selectedReal && (
        <ExecutionResultDialog
          initial={selectedReal}
          onClose={() => setSelectedReal(undefined)}
          onChanged={() => void reload(true)}
          onRetried={afterRetry}
        />
      )}
      {selectedSim && (
        <Dialog title={`Simulação · ${selectedSim.workflowName}`} wide onClose={() => setSelectedSim(undefined)}>
          <ExecutionLogs variant="dialog" simulation={selectedSim} />
        </Dialog>
      )}
      {stopMany && data?.stoppable && (
        <StopManyDialog
          stoppable={data.stoppable}
          filters={{
            ...(projectId ? { projectId } : {}),
            ...(workflowId ? { workflowId } : {}),
            ...(range.from ? { from: range.from } : {}),
            ...(range.until ? { until: range.until } : {}),
          }}
          filterText={describeFilters({
            flowName: workflowId ? flowName(workflowId) : undefined,
            scope: projectId ? 'Todos os fluxos deste projeto' : 'Todos os fluxos da organização',
            fromDate,
            toDate,
            status: statusFilter,
          })}
          statusFilter={statusFilter}
          onClose={() => setStopMany(false)}
          onDone={() => {
            setStopMany(false);
            void reload(true);
          }}
          onNotice={notify}
        />
      )}
    </Container>
  );
}

function leadChanges(lead: LeadRecord) {
  return JSON.stringify({
    status: lead.status,
    tags: lead.tags.filter(Boolean),
    assignedMembershipId: lead.assignedMembership?.id ?? null,
    whatsappConsent: lead.whatsappConsent ?? false,
    phone: lead.phone ?? '',
  });
}

export function LeadList() {
  const [leads, setLeads] = useState<LeadRecord[]>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sourceFilter, setSourceFilter] = useState('ALL');
  const [ownerFilter, setOwnerFilter] = useState('ALL');
  const [members, setMembers] = useState<Array<{ id: string; displayName: string }>>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedLead, setSelectedLead] = useState<LeadRecord>();
  const [openingLead, setOpeningLead] = useState<LeadRecord>();
  const [savedChanges, setSavedChanges] = useState('');
  const [leadConflict, setLeadConflict] = useState(false);
  const leadRequest = useRef(0);
  const savingRef = useRef(false);
  const dirty = !!selectedLead && leadChanges(selectedLead) !== savedChanges;

  useEffect(
    () => () => {
      leadRequest.current += 1;
    },
    [],
  );

  function closeLead() {
    if (savingRef.current) return;
    if (
      dirty &&
      !window.confirm('Descartar as alterações não salvas deste lead? Essa ação não pode ser desfeita.')
    )
      return;
    leadRequest.current += 1;
    setOpeningLead(undefined);
    setSelectedLead(undefined);
    setLeadConflict(false);
  }

  useEffect(() => {
    api<typeof members>('/memberships')
      .then(setMembers)
      .catch((e) => setError(e.message));
    api<{ role: string }>('/me')
      .then((me) => setCanEdit(['owner', 'editor'].includes(me.role)))
      .catch((e) => setError(e.message));
    api<LeadRecord[]>('/leads')
      .then(setLeads)
      .catch((e) => setError(e.message));
  }, []);

  async function openLead(lead: LeadRecord) {
    if (savingRef.current) return;
    if (
      dirty &&
      !window.confirm('Descartar as alterações não salvas deste lead? Essa ação não pode ser desfeita.')
    )
      return;
    const request = ++leadRequest.current;
    setOpeningLead(lead);
    setSelectedLead(undefined);
    setLeadConflict(false);
    setError('');
    try {
      const detail = await api<LeadRecord>(`/leads/${lead.id}`);
      if (request !== leadRequest.current) return;
      setSelectedLead(detail);
      setSavedChanges(leadChanges(detail));
    } catch (e) {
      if (request === leadRequest.current) setError((e as Error).message);
    } finally {
      if (request === leadRequest.current) setOpeningLead(undefined);
    }
  }
  async function reloadLead() {
    if (!selectedLead || savingRef.current || openingLead) return;
    if (
      dirty &&
      !window.confirm('Descartar as alterações não salvas deste lead e recarregar os dados atuais?')
    )
      return;
    const request = ++leadRequest.current;
    setOpeningLead(selectedLead);
    try {
      const detail = await api<LeadRecord>(`/leads/${selectedLead.id}`);
      if (request !== leadRequest.current) return;
      setSelectedLead(detail);
      setSavedChanges(leadChanges(detail));
      setLeads((rows) => rows?.map((row) => (row.id === detail.id ? { ...row, ...detail } : row)));
      setLeadConflict(false);
      setError('');
    } catch (e) {
      if (request === leadRequest.current) setError((e as Error).message);
    } finally {
      if (request === leadRequest.current) setOpeningLead(undefined);
    }
  }
  async function saveLead() {
    if (!selectedLead || savingRef.current || openingLead || leadConflict || !canEdit || !dirty) return;
    const request = leadRequest.current;
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const detail = await api<LeadRecord>(`/leads/${selectedLead.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          expectedRevision: selectedLead.revision,
          status: selectedLead.status,
          tags: selectedLead.tags.filter(Boolean),
          assignedMembershipId: selectedLead.assignedMembership?.id ?? null,
          whatsappConsent: selectedLead.whatsappConsent,
          ...(selectedLead.phone ? { phone: selectedLead.phone } : {}),
        }),
      });
      if (request !== leadRequest.current) return;
      setSelectedLead({ ...selectedLead, ...detail });
      setSavedChanges(leadChanges(detail));
      setLeads((rows) => rows?.map((row) => (row.id === detail.id ? { ...row, ...detail } : row)));
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) setLeadConflict(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (!leads && !error) return <Loading />;

  const filtered =
    leads?.filter((l) => {
      const matchesSearch =
        l.name.toLowerCase().includes(search.toLowerCase()) ||
        l.company.toLowerCase().includes(search.toLowerCase()) ||
        l.email.toLowerCase().includes(search.toLowerCase());
      const matchesStatus = statusFilter === 'ALL' || l.status === statusFilter;
      const matchesSource = sourceFilter === 'ALL' || l.source === sourceFilter;
      const matchesOwner =
        ownerFilter === 'ALL' ||
        (ownerFilter === 'NONE' ? !l.assignedMembership : l.assignedMembership?.id === ownerFilter);
      return matchesSearch && matchesStatus && matchesSource && matchesOwner;
    }) ?? [];

  return (
    <main className="listing-page">
      <div className="listing-heading">
        <div>
          <div className="eyebrow">Gestão Comercial Ativa</div>
          <h1>Leads & Oportunidades</h1>
          <p>Leads reais recebidos por webhook ou formulário, classificados e atribuídos a responsáveis.</p>
        </div>
        <Link href="/execucoes" className="btn">
          Ver execuções <ArrowRight size={14} />
        </Link>
      </div>

      <div
        style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center', marginBottom: '20px' }}
      >
        <div className="listing-search" style={{ flex: 1, marginBottom: 0 }}>
          <Search size={16} />
          <input
            aria-label="Buscar leads"
            placeholder="Buscar por nome, empresa ou e-mail…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          aria-label="Filtrar por status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            border: '1px solid #d1d5db',
            background: 'white',
            fontSize: '13px',
            color: '#374151',
          }}
        >
          <option value="ALL">Todos os status</option>
          <option value="QUALIFIED">Qualificados</option>
          <option value="DISQUALIFIED">Desqualificados</option>
          <option value="NEW">Novos</option>
        </select>
        <select
          aria-label="Filtrar por origem"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
        >
          <option value="ALL">Todas as origens</option>
          {[...new Set(leads?.map((l) => l.source))].map((source) => (
            <option value={source} key={source}>
              {source}
            </option>
          ))}
        </select>
        <select
          aria-label="Filtrar por responsável"
          value={ownerFilter}
          onChange={(e) => setOwnerFilter(e.target.value)}
        >
          <option value="ALL">Todos os responsáveis</option>
          <option value="NONE">Sem responsável</option>
          {members.map((member) => (
            <option key={member.id} value={member.id}>
              {member.displayName}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="validation-errors" role="alert">
          {error}
        </div>
      )}

      {filtered.length ? (
        <div className="table-overflow">
          <table className="process-table">
            <thead>
              <tr>
                <th>Lead / Empresa</th>
                <th>Contato</th>
                <th>Orçamento</th>
                <th>Status</th>
                <th>SDR Responsável</th>
                <th>Notificações</th>
                <th>Recebido em</th>
                <th>
                  <span className="sr-only">Ações</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((lead) => (
                <tr key={lead.id}>
                  <td>
                    <strong>{lead.name}</strong>
                    <div style={{ fontSize: '11px', color: '#64748b' }}>{lead.company}</div>
                  </td>
                  <td>{lead.email}</td>
                  <td>
                    {lead.source === 'whatsapp' && !lead.budget
                      ? 'Não informado'
                      : `R$ ${lead.budget.toLocaleString('pt-BR')}`}
                  </td>
                  <td>
                    <span
                      style={{
                        padding: '3px 8px',
                        borderRadius: '12px',
                        fontSize: '11px',
                        fontWeight: 600,
                        background:
                          lead.status === 'QUALIFIED'
                            ? '#dcfce7'
                            : lead.status === 'DISQUALIFIED'
                              ? '#fee2e2'
                              : '#fef3c7',
                        color:
                          lead.status === 'QUALIFIED'
                            ? '#166534'
                            : lead.status === 'DISQUALIFIED'
                              ? '#991b1b'
                              : '#92400e',
                      }}
                    >
                      {lead.status === 'QUALIFIED'
                        ? 'Qualificado'
                        : lead.status === 'DISQUALIFIED'
                          ? 'Desqualificado'
                          : lead.status}
                    </span>
                  </td>
                  <td>
                    {lead.assignedMembership ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          color: '#15803d',
                          fontWeight: 500,
                        }}
                      >
                        <UserCheck size={14} />
                        {lead.assignedMembership.displayName}
                      </span>
                    ) : (
                      <span style={{ color: '#94a3b8' }}>Não atribuído</span>
                    )}
                  </td>
                  <td>{lead.notificationsCount} gerada(s)</td>
                  <td>
                    {new Date(lead.createdAt).toLocaleString('pt-BR', {
                      day: '2-digit',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </td>
                  <td>
                    <Button onClick={() => openLead(lead)} aria-busy={openingLead?.id === lead.id}>
                      {openingLead?.id === lead.id && <LoaderCircle size={14} className="spin" />}
                      Ver detalhes
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !error && (
          <div className="empty-state">
            <Users size={32} />
            <h3>Nenhum lead comercial registrado</h3>
            <p>Envie um lead por webhook ou execute um teste para vê-lo qualificado aqui.</p>
          </div>
        )
      )}

      {openingLead && !selectedLead && (
        <div className="info-box" role="status" aria-live="polite">
          <LoaderCircle size={16} className="spin" /> Carregando detalhes de {openingLead.name}…
          <Button onClick={closeLead}>Cancelar carregamento</Button>
        </div>
      )}
      {selectedLead && (
        <Dialog title={`Lead · ${selectedLead.name}`} wide onClose={closeLead}>
          {leadConflict && (
            <div className="info-box">
              <p>
                Este lead foi alterado por outra pessoa. Suas edições continuam nesta janela. Recarregue os
                dados atuais antes de editar e salvar novamente.
              </p>
              <Button onClick={reloadLead} disabled={!!openingLead || saving}>
                Recarregar dados
              </Button>
            </div>
          )}
          {openingLead && <p role="status">Recarregando dados do lead…</p>}
          {error && (
            <div className="validation-errors" role="alert">
              {error}
            </div>
          )}
          <div style={{ padding: '8px 0', fontSize: '14px', lineHeight: 1.6 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '16px',
                marginBottom: '20px',
              }}
            >
              <div>
                <p>
                  <strong>Empresa:</strong> {selectedLead.company}
                </p>
                <p>
                  <strong>E-mail:</strong> {selectedLead.email}
                </p>
                <p>
                  <strong>Origem:</strong> {selectedLead.source}
                </p>
              </div>
              <div>
                <p>
                  <strong>Orçamento:</strong> R$ {selectedLead.budget.toLocaleString('pt-BR')}
                </p>
                <p>
                  <strong>Score de Qualificação:</strong> {selectedLead.score} / 100
                </p>
                <p>
                  <strong>SDR Responsável:</strong>{' '}
                  {selectedLead.assignedMembership?.displayName ?? 'Aguardando atribuição'}
                </p>
              </div>
            </div>

            {Array.isArray(selectedLead.tags) && selectedLead.tags.length > 0 && (
              <div style={{ marginBottom: '16px' }}>
                <strong>Etiquetas:</strong>
                <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                  {selectedLead.tags.map((tag) => (
                    <span
                      key={tag}
                      style={{
                        padding: '2px 8px',
                        background: '#f1f5f9',
                        borderRadius: '4px',
                        fontSize: '12px',
                        color: '#475569',
                      }}
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <fieldset disabled={!canEdit || saving || !!openingLead} className="inspector-fields">
              <label className="field">
                Responsável
                <select
                  value={selectedLead.assignedMembership?.id ?? ''}
                  onChange={(e) =>
                    setSelectedLead({
                      ...selectedLead,
                      assignedMembership: e.target.value
                        ? { ...members.find((m) => m.id === e.target.value)!, role: 'editor' }
                        : null,
                    })
                  }
                >
                  <option value="">Sem responsável</option>
                  {members.map((member) => (
                    <option value={member.id} key={member.id}>
                      {member.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Status
                <select
                  value={selectedLead.status}
                  onChange={(e) => setSelectedLead({ ...selectedLead, status: e.target.value })}
                >
                  {['NEW', 'IN_PROGRESS', 'QUALIFIED', 'DISQUALIFIED', 'CONVERTED'].map((status) => (
                    <option key={status} value={status}>
                      {
                        (
                          {
                            NEW: 'Novo',
                            IN_PROGRESS: 'Em atendimento',
                            QUALIFIED: 'Qualificado',
                            DISQUALIFIED: 'Desqualificado',
                            CONVERTED: 'Convertido',
                          } as Record<string, string>
                        )[status]
                      }
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Etiquetas (separadas por vírgula)
                <input
                  value={selectedLead.tags.join(', ')}
                  onChange={(e) =>
                    setSelectedLead({ ...selectedLead, tags: e.target.value.split(',').map((t) => t.trim()) })
                  }
                />
              </label>
              <label className="field">
                Telefone WhatsApp
                <input
                  value={selectedLead.phone ?? ''}
                  placeholder="+5511999999999"
                  onChange={(e) => setSelectedLead({ ...selectedLead, phone: e.target.value })}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={selectedLead.whatsappConsent ?? false}
                  onChange={(e) => setSelectedLead({ ...selectedLead, whatsappConsent: e.target.checked })}
                />{' '}
                Consentimento do destinatário confirmado para este canal
              </label>
              <Button
                onClick={saveLead}
                disabled={!canEdit || saving || !!openingLead || leadConflict || !dirty}
              >
                {saving ? 'Salvando alterações do lead…' : 'Salvar alterações do lead'}
              </Button>
            </fieldset>
            {saving && <p role="status">Salvando alterações. Aguarde para fechar esta janela.</p>}
            <h3>Conversa e mensagens</h3>
            {selectedLead.conversation?.length ? (
              selectedLead.conversation.map((event) => (
                <div className="info-box" key={event.id}>
                  <div>
                    <small>
                      {new Date(event.createdAt).toLocaleString('pt-BR')} · Recebida · {event.status}
                    </small>
                    <p>{event.text}</p>
                    {event.errorCode && <p>{event.errorCode}</p>}
                  </div>
                </div>
              ))
            ) : (
              <p className="field-helper">Nenhuma mensagem recebida vinculada.</p>
            )}
            {selectedLead.notifications
              ?.filter((item) => ['WHATSAPP', 'EMAIL'].includes(item.channel))
              .map((item) => (
                <div className="info-box" key={item.id}>
                  {item.channel} · {item.status}
                  {item.providerMessageId ? ` · ID: ${item.providerMessageId}` : ''}
                  {item.errorCode ? ` · ${item.errorCode}` : ''}
                </div>
              ))}
            <h3>Histórico de automações</h3>
            {selectedLead.executions?.length ? (
              selectedLead.executions.map((execution) => (
                <div className="info-box" key={execution.id}>
                  <span>
                    {new Date(execution.createdAt).toLocaleString('pt-BR')} · {execution.status} · tentativa{' '}
                    {execution.attempt}
                    {execution.errorCode ? ` · ${execution.errorCode}` : ''}
                  </span>
                </div>
              ))
            ) : (
              <p className="field-helper">Nenhuma execução vinculada.</p>
            )}

            <div style={{ textAlign: 'right', marginTop: '20px' }}>
              <Button variant="primary" onClick={closeLead} disabled={saving}>
                Fechar
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </main>
  );
}
