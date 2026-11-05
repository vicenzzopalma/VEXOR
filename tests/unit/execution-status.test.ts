import { describe, expect, it } from 'vitest';
import {
  crashDetectorLabels,
  executionStatusHints,
  executionStatusLabels,
  executionStatuses,
  inProgressStatuses,
  isInProgressStatus,
  isRetryableStatus,
  isStoppableStatus,
  isTerminalStatus,
  retryableStatuses,
  stoppableStatuses,
  terminalStatuses,
  type CrashDetector,
} from '@eimax/workflow-schema';

describe('Estados de execução compartilhados entre API e web', () => {
  it('todo estado tem rótulo e dica em português', () => {
    expect(executionStatuses).toHaveLength(7);
    for (const status of executionStatuses) {
      expect(executionStatusLabels[status]?.trim().length).toBeGreaterThan(0);
      expect(executionStatusHints[status]?.trim().length).toBeGreaterThan(0);
    }
    expect(executionStatusLabels.CANCELED).toBe('Cancelada');
    expect(executionStatusLabels.CRASHED).toBe('Quebrada');
    expect(Object.keys(executionStatusLabels).sort()).toEqual([...executionStatuses].sort());
    expect(Object.keys(executionStatusHints).sort()).toEqual([...executionStatuses].sort());
  });

  it('parável, em andamento e terminal são coerentes', () => {
    // Nenhum estado parável é terminal e, juntos, cobrem todos os estados.
    expect(stoppableStatuses.some((s) => (terminalStatuses as readonly string[]).includes(s))).toBe(false);
    expect([...stoppableStatuses, ...terminalStatuses].sort()).toEqual([...executionStatuses].sort());
    // Em andamento: RUNNING antes de QUEUED, ambos paráveis; SUSPENDED é parável, mas não "em andamento".
    expect(inProgressStatuses).toEqual(['RUNNING', 'QUEUED']);
    expect(inProgressStatuses.every((s) => isStoppableStatus(s))).toBe(true);
    expect(isInProgressStatus('SUSPENDED')).toBe(false);
    // Repetíveis: só FAILED e CRASHED, ambos terminais.
    expect([...retryableStatuses].sort()).toEqual(['CRASHED', 'FAILED']);
    expect(retryableStatuses.every((s) => isTerminalStatus(s))).toBe(true);
    expect(isRetryableStatus('CANCELED')).toBe(false);
    expect(isRetryableStatus('COMPLETED')).toBe(false);
  });

  it('as funções is* respondem pelo conjunto certo e recusam valores desconhecidos', () => {
    for (const status of executionStatuses) {
      expect(isStoppableStatus(status)).toBe((stoppableStatuses as readonly string[]).includes(status));
      expect(isTerminalStatus(status)).toBe((terminalStatuses as readonly string[]).includes(status));
      expect(isInProgressStatus(status)).toBe((inProgressStatuses as readonly string[]).includes(status));
      expect(isRetryableStatus(status)).toBe((retryableStatuses as readonly string[]).includes(status));
    }
    for (const unknown of ['', 'queued', 'DONE', 'ERROR'])
      expect([isStoppableStatus, isTerminalStatus, isInProgressStatus, isRetryableStatus].some((fn) => fn(unknown))).toBe(
        false,
      );
  });

  it('todo detector de quebra tem explicação', () => {
    const detectors: CrashDetector[] = ['LEASE_EXPIRED', 'START_FAILURE', 'PERSISTENCE_FAILURE'];
    expect(Object.keys(crashDetectorLabels).sort()).toEqual([...detectors].sort());
    for (const detector of detectors) expect(crashDetectorLabels[detector].trim().length).toBeGreaterThan(0);
  });
});
