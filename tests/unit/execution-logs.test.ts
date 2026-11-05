import { describe, expect, it } from 'vitest';
import {
  LOGS_MIN_HEIGHT,
  buildLogRows,
  clampHeight,
  detailPollMs,
  executionTiming,
  formatDuration,
  initialStepKey,
  logsHeightBounds,
  nextStepIndex,
  type LogStep,
} from '../../apps/web/components/execution-logs';

const step = (nodeId: string, status: string, extra: Partial<LogStep> = {}): LogStep => ({
  id: `step-${nodeId}`,
  nodeId,
  name: nodeId,
  status,
  input: {},
  output: {},
  durationMs: 5,
  message: '',
  ...extra,
});
const checkpoint = (id: string, nodeId: string, resumeAt = '2026-10-30T12:00:00.000Z', status = 'WAITING') => ({
  id,
  nodeId,
  resumeAt,
  status,
});

describe('Painel de logs: etapa escolhida ao exibir uma execução', () => {
  const rowsOf = (steps: LogStep[]) => buildLogRows(steps).rows;
  it('escolhe a primeira etapa que falhou', () => {
    const rows = rowsOf([step('a', 'success'), step('b', 'failed'), step('c', 'failed')]);
    expect(initialStepKey(rows, 'FAILED')).toBe('step-b');
  });
  it('sem falha, escolhe a última executada (não percorridas não contam)', () => {
    const steps = [step('a', 'success'), step('b', 'success'), step('c', 'skipped')];
    expect(initialStepKey(rowsOf(steps), 'COMPLETED')).toBe('step-b');
    // Aguardando ou cancelada também seguem a regra; estados antigos em maiúsculas contam como sucesso.
    expect(initialStepKey(rowsOf(steps), 'SUSPENDED')).toBe('step-b');
    expect(initialStepKey(rowsOf([step('a', 'COMPLETED')]), 'CANCELED')).toBe('step-a');
  });
  it('na fila ou em andamento, nada fica escolhido', () => {
    const rows = rowsOf([step('a', 'success'), step('b', 'failed')]);
    expect(initialStepKey(rows, 'RUNNING')).toBeUndefined();
    expect(initialStepKey(rows, 'QUEUED')).toBeUndefined();
  });
  it('sem etapas registradas, nada fica escolhido', () => {
    expect(initialStepKey([], 'CRASHED')).toBeUndefined();
  });
});

describe('Painel de logs: linhas, numeração e separadores de espera', () => {
  it('numera as executadas, separa as não percorridas e põe "Espera até" depois do bloco de espera', () => {
    const { rows, skipped } = buildLogRows(
      [
        step('trigger', 'success'),
        step('wait', 'success'),
        step('assign', 'skipped'),
        step('notify', 'success'),
      ],
      [checkpoint('cp1', 'wait', '2026-11-02T09:30:00.000Z')],
    );
    expect(rows.map((row) => (row.kind === 'step' ? `${row.number}:${row.step.nodeId}` : `espera:${row.nodeId}`))).toEqual([
      '1:trigger',
      '2:wait',
      'espera:wait',
      '3:notify',
    ]);
    const wait = rows[2];
    expect(wait.kind === 'wait' && wait.resumeAt).toBe('2026-11-02T09:30:00.000Z');
    expect(skipped.map((row) => row.step.nodeId)).toEqual(['assign']);
    expect(skipped[0].number).toBe(0);
  });
  it('várias esperas: um separador depois de cada bloco, sem repetir', () => {
    const { rows } = buildLogRows(
      [step('w1', 'success'), step('mid', 'success'), step('w2', 'success')],
      [checkpoint('a', 'w1'), checkpoint('b', 'w2', '2026-11-03T00:00:00.000Z', 'CANCELED')],
    );
    expect(rows.map((row) => row.key)).toEqual(['step-w1', 'wait:a', 'step-mid', 'step-w2', 'wait:b']);
    const last = rows.at(-1)!;
    expect(last.kind === 'wait' && last.status).toBe('CANCELED');
  });
  it('espera sem etapa registrada (dados antigos) vai para o fim', () => {
    const { rows } = buildLogRows([step('a', 'success')], [checkpoint('orfa', 'sumiu')]);
    expect(rows.map((row) => row.key)).toEqual(['step-a', 'wait:orfa']);
  });
  it('etapas sem id (simulação) ganham chave estável pela posição', () => {
    const { rows } = buildLogRows([step('a', 'success', { id: undefined }), step('a', 'success', { id: undefined })]);
    expect(rows.map((row) => row.key)).toEqual(['a#0', 'a#1']);
  });
});

describe('Painel de logs: teclado (J/K, setas, Home e End)', () => {
  it('J e seta para baixo avançam e param na última', () => {
    expect(nextStepIndex('j', 0, 3)).toBe(1);
    expect(nextStepIndex('J', 1, 3)).toBe(2);
    expect(nextStepIndex('ArrowDown', 2, 3)).toBe(2);
  });
  it('K e seta para cima voltam e param na primeira', () => {
    expect(nextStepIndex('k', 2, 3)).toBe(1);
    expect(nextStepIndex('K', 0, 3)).toBe(0);
    expect(nextStepIndex('ArrowUp', 0, 3)).toBe(0);
  });
  it('sem seleção, J vai para a primeira e K para a última', () => {
    expect(nextStepIndex('j', -1, 4)).toBe(0);
    expect(nextStepIndex('ArrowDown', -1, 4)).toBe(0);
    expect(nextStepIndex('k', -1, 4)).toBe(3);
    expect(nextStepIndex('ArrowUp', -1, 4)).toBe(3);
  });
  it('Home e End vão para a primeira e a última', () => {
    expect(nextStepIndex('Home', 2, 5)).toBe(0);
    expect(nextStepIndex('End', 0, 5)).toBe(4);
    expect(nextStepIndex('End', -1, 1)).toBe(0);
  });
  it('outras teclas e lista vazia não mudam nada', () => {
    expect(nextStepIndex('Enter', 1, 3)).toBeUndefined();
    expect(nextStepIndex('x', 1, 3)).toBeUndefined();
    expect(nextStepIndex('j', -1, 0)).toBeUndefined();
    expect(nextStepIndex('End', -1, 0)).toBeUndefined();
  });
});

describe('Painel de logs: altura e atualização', () => {
  it('altura padrão de 30% da janela, mínimo de 160 px e máximo de 75% (60% no celular)', () => {
    expect(logsHeightBounds(1000)).toEqual({ min: LOGS_MIN_HEIGHT, max: 750, initial: 300 });
    expect(logsHeightBounds(1000, true).max).toBe(600);
    expect(logsHeightBounds(400).initial).toBe(LOGS_MIN_HEIGHT);
    // Janela minúscula: o máximo nunca fica abaixo do mínimo.
    expect(logsHeightBounds(150).max).toBe(LOGS_MIN_HEIGHT);
    expect(clampHeight(90, 160, 750)).toBe(160);
    expect(clampHeight(900, 160, 750)).toBe(750);
    expect(clampHeight(321.6, 160, 750)).toBe(322);
  });
  it('consulta o detalhe a cada 2 s na fila e em andamento, 15 s aguardando e para quando termina', () => {
    const now = Date.parse('2026-10-30T12:00:00.000Z');
    expect(detailPollMs({ status: 'QUEUED' }, now)).toBe(2000);
    expect(detailPollMs({ status: 'RUNNING' }, now)).toBe(2000);
    const far = [checkpoint('a', 'w', '2026-10-30T13:00:00.000Z')];
    expect(detailPollMs({ status: 'SUSPENDED', checkpoints: far }, now)).toBe(15000);
    // Perto da data de continuar, consulta mais vezes para mostrar a retomada.
    const soon = [checkpoint('a', 'w', '2026-10-30T12:00:10.000Z')];
    expect(detailPollMs({ status: 'SUSPENDED', checkpoints: soon }, now)).toBe(2000);
    const consumed = [checkpoint('a', 'w', '2026-10-30T12:00:10.000Z', 'CONSUMED')];
    expect(detailPollMs({ status: 'SUSPENDED', checkpoints: consumed }, now)).toBe(15000);
    for (const status of ['COMPLETED', 'FAILED', 'CANCELED', 'CRASHED']) expect(detailPollMs({ status }, now)).toBe(0);
    expect(detailPollMs(undefined, now)).toBe(0);
  });
});

describe('Duração das execuções', () => {
  it('formata milissegundos, segundos, minutos, horas e dias', () => {
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(1240)).toBe('1,2 s');
    expect(formatDuration(9999)).toBe('9,9 s');
    expect(formatDuration(42000)).toBe('42 s');
    expect(formatDuration(185000)).toBe('3 min 5 s');
    expect(formatDuration(2 * 3600000 + 10 * 60000)).toBe('2 h 10 min');
    expect(formatDuration(28 * 3600000)).toBe('1 d 4 h');
    expect(formatDuration(null)).toBe('');
    expect(formatDuration(-5)).toBe('');
  });
  it('ao vivo: em andamento desde o início, na fila desde a criação; terminada usa a duração registrada', () => {
    const now = Date.parse('2026-10-30T12:01:05.000Z');
    const base = { createdAt: '2026-10-30T12:00:00.000Z', startedAt: '2026-10-30T12:00:50.000Z' };
    expect(executionTiming({ ...base, status: 'RUNNING' }, now)).toEqual({ live: true, text: '15 s' });
    expect(executionTiming({ ...base, status: 'QUEUED', startedAt: null }, now)).toEqual({
      live: true,
      text: 'na fila há 1 min 5 s',
    });
    expect(executionTiming({ ...base, status: 'COMPLETED', durationMs: 1500 }, now)).toEqual({
      live: false,
      text: '1,5 s',
    });
    expect(
      executionTiming(
        { ...base, status: 'CANCELED', durationMs: null, finishedAt: '2026-10-30T12:00:52.000Z' },
        now,
      ).text,
    ).toBe('2,0 s');
  });
});
