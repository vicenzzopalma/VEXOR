import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient, type ExecutionStatus } from '@prisma/client';
import { createSdrTemplate } from '@eimax/workflow-schema';

const db = new PrismaClient();
const sessions = JSON.parse(readFileSync('.local/development-sessions.json', 'utf8'));
async function request(path: string, role = 'owner', method = 'GET', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:4000${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${sessions[role]}`,
      'Content-Type': 'application/json',
      'x-eimax-client': 'workspace',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
let flowId: string, projectId: string, otherFlowId: string, otherProjectId: string;
beforeAll(async () => {
  const local = await db.workflow.create({
    data: { organizationId: 'org-local', draft: createSdrTemplate() },
  });
  const other = await db.workflow.create({
    data: { organizationId: 'org-other', draft: createSdrTemplate() },
  });
  flowId = local.id;
  projectId = local.projectId;
  otherFlowId = other.id;
  otherProjectId = other.projectId;
  await db.execution.createMany({
    data: Array.from({ length: 25 }, () => ({
      organizationId: 'org-local',
      workflowId: flowId,
      eventKey: randomUUID(),
      createdAt: new Date(Date.UTC(2026, 0, 1, 12)),
    })),
  });
  await db.execution.create({
    data: { organizationId: 'org-other', workflowId: otherFlowId, eventKey: randomUUID() },
  });
});
afterAll(() => db.$disconnect());

describe('Busca paginada de execuções', () => {
  it('filtra no banco e pagina sem repetir linhas com datas iguais', async () => {
    const query = `workflowId=${flowId}&status=QUEUED&from=2026-01-01T00%3A00%3A00.000Z&until=2026-01-02T00%3A00%3A00.000Z`;
    const first = await request(`/executions/search?${query}&page=1`);
    const second = await request(`/executions/search?${query}&page=2`);
    expect(first.status).toBe(200);
    expect(first.data.total).toBe(25);
    expect(first.data.items).toHaveLength(20);
    expect(second.data.items).toHaveLength(5);
    expect(new Set([...first.data.items, ...second.data.items].map((r: { id: string }) => r.id)).size).toBe(
      25,
    );
    expect((await request(`/executions/search?workflowId=${flowId}&status=FAILED`)).data.total).toBe(0);
    expect((await request(`/projects/${projectId}/executions/search?${query}`)).data.total).toBe(25);
  });
  it('respeita empresa e projeto, mesmo com identificadores de outra empresa', async () => {
    expect((await request(`/executions/search?workflowId=${otherFlowId}`)).data.total).toBe(0);
    expect((await request(`/executions/search?workflowId=${flowId}`, 'other')).data.total).toBe(0);
    expect((await request(`/projects/${otherProjectId}/executions/search`)).status).toBe(404);
    expect(
      (await request(`/projects/${projectId}/executions/search?workflowId=${otherFlowId}`)).data.total,
    ).toBe(0);
  });
  it('rejeita filtros inválidos e empresa fornecida pelo cliente', async () => {
    for (const query of [
      'page=0',
      'page=100001',
      'status=INVALID',
      'organizationId=org-other',
      'from=2026-01-02T00%3A00%3A00Z&until=2026-01-01T00%3A00%3A00Z',
    ])
      expect((await request(`/executions/search?${query}`)).status).toBe(400);
  });
  it('aceita cancelada e quebrada e põe em andamento primeiro, sem repetir linhas entre páginas', async () => {
    const flow = await db.workflow.create({ data: { organizationId: 'org-local', draft: createSdrTemplate() } });
    const base = Date.UTC(2026, 1, 10, 12);
    const at = (minutes: number) => new Date(base + minutes * 60000);
    // Em andamento fica longe da fila do worker (lease e disponibilidade no futuro).
    const future = new Date('2999-01-01T00:00:00.000Z');
    const make = (status: ExecutionStatus, minutes: number, extra: object = {}) => ({
      organizationId: 'org-local',
      workflowId: flow.id,
      eventKey: randomUUID(),
      status,
      createdAt: at(minutes),
      ...extra,
    });
    const others: ExecutionStatus[] = ['COMPLETED', 'FAILED', 'CANCELED', 'CRASHED'];
    await db.execution.createMany({
      data: [
        ...[1, 5, 9].map((m) => make('RUNNING', m, { leaseToken: 'busca', leaseUntil: future })),
        ...[2, 6, 10, 14].map((m) => make('QUEUED', m, { availableAt: future })),
        // As mais recentes não estão em andamento: a ordem não é só por data.
        ...Array.from({ length: 18 }, (_, i) => make(others[i % 4], 20 + i)),
      ],
    });
    const query = `workflowId=${flow.id}`;
    const first = await request(`/executions/search?${query}&page=1`);
    const second = await request(`/executions/search?${query}&page=2`);
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({
      total: 25,
      page: 1,
      pageSize: 20,
      inProgressCount: 7,
      stoppable: { RUNNING: 3, QUEUED: 4, SUSPENDED: 0 },
    });
    const items = [...first.data.items, ...second.data.items] as Array<{ id: string; status: string; createdAt: string }>;
    expect(first.data.items).toHaveLength(20);
    expect(second.data.items).toHaveLength(5);
    expect(new Set(items.map((i) => i.id)).size).toBe(25);
    expect(items.slice(0, 3).map((i) => i.createdAt)).toEqual([9, 5, 1].map((m) => at(m).toISOString()));
    expect(items.slice(0, 3).every((i) => i.status === 'RUNNING')).toBe(true);
    expect(items.slice(3, 7).map((i) => i.createdAt)).toEqual([14, 10, 6, 2].map((m) => at(m).toISOString()));
    expect(items.slice(3, 7).every((i) => i.status === 'QUEUED')).toBe(true);
    expect(items.slice(7).map((i) => i.createdAt)).toEqual(
      Array.from({ length: 18 }, (_, i) => at(37 - i).toISOString()),
    );
    for (const [status, total] of [
      ['CANCELED', 4],
      ['CRASHED', 4],
      ['RUNNING', 3],
    ] as const) {
      const res = await request(`/executions/search?${query}&status=${status}`);
      expect(res.status).toBe(200);
      expect(res.data.total).toBe(total);
      expect(res.data.items.every((i: { status: string }) => i.status === status)).toBe(true);
    }
    expect((await request(`/executions/search?${query}&status=CRASHED`)).data.inProgressCount).toBe(0);
    // Limpeza: para as que ficaram em andamento.
    const stopped = await request('/executions/stop', 'owner', 'POST', {
      statuses: ['QUEUED', 'RUNNING'],
      workflowId: flow.id,
    });
    expect(stopped.data).toMatchObject({ stopped: 7, limitReached: false });
  });
});
