import { describe, expect, it } from 'vitest';
import { createSdrTemplate, sampleLead, validateWorkflow, type Workflow } from '@eimax/workflow-schema';
import {
  executeDurableSegment,
  interpretWorkflow,
  simulateWorkflow,
  type EffectAdapter,
} from '@eimax/workflow-engine';

// Modelo: gatilho → condição (orçamento ≥ 1000) → Sim: atribuir → etiqueta → gestor; Não: e-mail.
function flow(): Workflow {
  const f = createSdrTemplate();
  // A etiqueta (bloco que vai falhar) usa o telefone; o gestor usa o nome e a saída da atribuição.
  f.nodes.find((n) => n.id === 'tag')!.config.tag = 'Ligar para {{lead.phone}}';
  f.nodes.find((n) => n.id === 'notify')!.config.message = 'Lead {{lead.name}} com {{steps.assign.assignedTo}}';
  return f;
}
const lead = { ...sampleLead, phone: '+5511988887777', message: 'Mensagem privada recebida' };

/** Adaptador de efeitos que registra os blocos executados e falha nos blocos pedidos. */
function effects(failOn: string[] = []) {
  const ran: string[] = [];
  const received: Record<string, Record<string, unknown>> = {};
  const adapter: EffectAdapter = {
    async execute(node) {
      ran.push(node.id);
      received[node.id] = node.config;
      if (failOn.includes(node.id)) throw new Error('ASSIGNMENT_MEMBER_UNAVAILABLE');
      if (node.type === 'sdr.assign') return { output: { assigned: true, team: 'x', assignedTo: 'Ana' }, message: 'ok' };
      if (node.type === 'tag.add') return { output: { tagged: true, tag: node.config.tag }, message: 'ok' };
      return { output: { notified: true, notificationId: 'n1' }, message: 'ok' };
    },
  };
  return { adapter, ran, received };
}

describe('Ponto de repetição na falha de um bloco', () => {
  it('devolve o bloco que falhou e o estado anterior a ele, minimizado', async () => {
    expect(validateWorkflow(flow())).toEqual([]);
    const first = effects(['tag']);
    const result = await executeDurableSegment(flow(), lead, first.adapter);
    expect(result.status).toBe('failed');
    expect(first.ran).toEqual(['assign', 'tag']);
    expect(result.failure?.nodeId).toBe('tag');
    const state = result.failure!.state;
    // O bloco que falhou fica fora de `visited` e é o próximo a rodar.
    expect(state.visited).toEqual(['trigger', 'qualify', 'assign']);
    expect(state.nextNodeId).toBe('tag');
    expect(state.assignedTo).toBe('Ana');
    // Só o que o bloco que falhou e os seguintes usam: telefone (etiqueta) e a saída da atribuição.
    expect(state.lead.phone).toBe(lead.phone);
    expect(state.lead).not.toHaveProperty('message');
    expect(state.outputs).toEqual({ trigger: {}, qualify: {}, assign: { assignedTo: 'Ana' } });
    expect(state.outputs).not.toHaveProperty('tag');
  });

  it('sem variáveis pendentes, telefone e mensagem não ficam no estado', async () => {
    const plain = createSdrTemplate();
    const result = await executeDurableSegment(plain, lead, effects(['tag']).adapter);
    expect(result.failure?.state.lead).not.toHaveProperty('phone');
    expect(result.failure?.state.lead).not.toHaveProperty('message');
    expect(result.failure?.state.outputs).toEqual({ trigger: {}, qualify: {}, assign: {} });
  });

  it('retomar com esse estado executa só a partir do bloco que falhou', async () => {
    const failed = await executeDurableSegment(flow(), lead, effects(['tag']).adapter);
    const second = effects();
    const resumed = await executeDurableSegment(flow(), lead, second.adapter, failed.failure!.state);
    expect(resumed.status).toBe('success');
    expect(resumed.failure).toBeUndefined();
    // Os blocos anteriores nem rodam de novo nem viram "não percorrido".
    expect(second.ran).toEqual(['tag', 'notify']);
    expect(resumed.steps.filter((s) => s.status === 'success').map((s) => s.nodeId)).toEqual(['tag', 'notify']);
    expect(resumed.steps.filter((s) => s.status === 'skipped').map((s) => s.nodeId)).toEqual(['nurture']);
    expect(resumed.steps.some((s) => ['trigger', 'qualify', 'assign'].includes(s.nodeId))).toBe(false);
    // As variáveis guardadas continuam resolvendo nos blocos seguintes.
    expect(second.received.tag.tag).toBe(`Ligar para ${lead.phone}`);
    expect(second.received.notify.message).toBe(`Lead ${lead.name} com Ana`);
  });

  it('falha de novo no mesmo bloco devolve o mesmo ponto de repetição', async () => {
    const failed = await executeDurableSegment(flow(), lead, effects(['tag']).adapter);
    const again = await executeDurableSegment(flow(), lead, effects(['tag']).adapter, failed.failure!.state);
    expect(again.status).toBe('failed');
    expect(again.failure).toEqual(failed.failure);
  });

  it('falha depois de retomar uma espera guarda os blocos de todos os segmentos', async () => {
    const f = flow();
    f.nodes.push({ ...f.nodes.find((n) => n.id === 'tag')!, id: 'wait', type: 'wait', config: { minutes: 1 } });
    f.edges = f.edges.map((e) => (e.id === 'e4' ? { ...e, target: 'wait' } : e));
    f.edges.push({ id: 'e6', source: 'wait', target: 'tag' });
    expect(validateWorkflow(f)).toEqual([]);
    const suspended = await executeDurableSegment(f, lead, effects().adapter);
    expect(suspended.status).toBe('suspended');
    // Espera: mesmo comportamento de antes (a espera entra em `visited`, o próximo é a etiqueta).
    expect(suspended.suspension!.state.visited).toEqual(['trigger', 'qualify', 'assign', 'wait']);
    expect(suspended.suspension!.state.nextNodeId).toBe('tag');
    expect(suspended.suspension!.state.outputs.assign).toEqual({ assignedTo: 'Ana' });
    expect(suspended.suspension!.state.lead.phone).toBe(lead.phone);
    expect(suspended.suspension!.state.lead).not.toHaveProperty('message');
    const failed = await executeDurableSegment(f, lead, effects(['tag']).adapter, suspended.suspension!.state);
    expect(failed.status).toBe('failed');
    expect(failed.failure).toMatchObject({
      nodeId: 'tag',
      state: { visited: ['trigger', 'qualify', 'assign', 'wait'], nextNodeId: 'tag', assignedTo: 'Ana' },
    });
  });

  it('a simulação não muda: sem estado de repetição e com as mesmas etapas', async () => {
    const steps = await simulateWorkflow(createSdrTemplate(), sampleLead);
    expect(steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['trigger', 'success'],
      ['qualify', 'success'],
      ['assign', 'success'],
      ['tag', 'success'],
      ['notify', 'success'],
      ['nurture', 'skipped'],
    ]);
    // Sem `durable`, uma falha só registra a etapa: nada de ponto de repetição.
    const failing = await interpretWorkflow(flow(), lead, effects(['tag']).adapter);
    expect(failing.find((s) => s.nodeId === 'tag')?.status).toBe('failed');
    expect(failing.filter((s) => s.status === 'skipped').map((s) => s.nodeId).sort()).toEqual(['notify', 'nurture']);
  });
});
