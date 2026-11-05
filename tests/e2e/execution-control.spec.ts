import { test, expect, type Browser, type Page, type TestInfo } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { reserveExecution } from '@eimax/workflow-runtime';
import { waitForExecution } from '../integration/helpers';

process.env.DATABASE_URL ??= 'postgresql://eimax:eimax_local_only@127.0.0.1:55432/eimax_test?schema=public';
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());

const headers = { 'x-eimax-client': 'workspace' };
const lead = {
  name: 'Marina Costa',
  email: 'marina@example.com',
  company: 'Acme Studio',
  budget: 5000,
  score: 85,
  source: 'formulario',
};
const OWNER_ONLY = /Só o proprietário pode ativar um fluxo desativado/;
const UNSUPPORTED = 'A API em execução ainda não oferece parar e repetir execuções.';

/**
 * A reserva pega a próxima execução da fila de qualquer teste (ordem por `availableAt`). Cada rodada usa
 * uma data mais antiga que a anterior (2000-01-01 menos o tempo desde 2026), então a nossa vem primeiro.
 */
const firstInQueue = (offsetMs = 0) =>
  new Date(Date.UTC(2000, 0, 1) - (Date.now() - Date.UTC(2026, 0, 1)) - offsetMs);
async function putFirst(id: string, offsetMs = 0, extra: { maxAttempts?: number } = {}) {
  await db.execution.update({ where: { id }, data: { availableAt: firstInQueue(offsetMs), ...extra } });
}
/** Garante a sessão local (proprietário) no contexto antes de chamar a API por page.request. */
async function openSession(page: Page) {
  await page.goto('/execucoes');
  await page.request.post('/api/development/session', { headers });
}
async function createPublished(page: Page, name: string) {
  const created = await page.request.post('/api/workflows', { headers, data: { template: 'sdr', name } });
  expect(created.ok()).toBe(true);
  const workflow = await created.json();
  const published = await page.request.post(`/api/workflows/${workflow.id}/publish`, {
    headers,
    data: { revision: workflow.revision },
  });
  expect(published.ok()).toBe(true);
  return workflow as { id: string; revision: number; projectId: string };
}
async function execute(page: Page, workflowId: string, name: string, budget = 5000) {
  const response = await page.request.post(`/api/workflows/${workflowId}/execute`, {
    headers,
    data: { lead: { ...lead, name, budget } },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as { id: string; status: string };
}
async function createFromTemplate(page: Page, label: string) {
  await page.goto('/templates');
  await page.getByRole('button', { name: 'Usar este modelo' }).click();
  const name = `${label} ${Date.now()}`;
  await page.getByRole('textbox', { name: 'Nome do processo', exact: true }).fill(name);
  await page.getByRole('button', { name: 'Criar e personalizar' }).click();
  await expect(page).toHaveURL(/\/editor\//, { timeout: 30000 });
  await expect(page.locator('.react-flow__node')).toHaveCount(6);
  return { id: new URL(page.url()).pathname.split('/').pop()!, name };
}
async function closeInspector(page: Page) {
  const close = page.getByRole('button', { name: 'Fechar propriedades' });
  if (await close.isVisible()) await close.click();
}
async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}
/** Contexto novo com a sessão do editor (o token nunca vai para o log nem para capturas). */
async function editorPage(browser: Browser, info: TestInfo) {
  const sessions = JSON.parse(readFileSync('.local/development-sessions.json', 'utf8'));
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL } = info.project.use;
  const context = await browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL });
  await context.addCookies([{ name: 'eimax_session', value: sessions.editor, url: 'http://127.0.0.1:3001' }]);
  return { context, page: await context.newPage() };
}
const watchErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
};

test('só o proprietário religa: o editor desliga com confirmação e não consegue ativar', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(150000);
  const errors = watchErrors(page);
  const { id, name } = await createFromTemplate(page, `Só o dono ${info.project.name}`);
  await closeInspector(page);
  await page.getByRole('button', { name: 'Publicar', exact: true }).click();
  await page.getByRole('button', { name: 'Publicar versão' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Versão 1 publicada' })).toBeVisible();
  const ownerToggle = page.getByRole('switch', { name: 'Ativo', exact: true });
  await expect(ownerToggle).toHaveAttribute('aria-checked', 'true');

  const editor = await editorPage(browser, info);
  const editorErrors = watchErrors(editor.page);
  try {
    await editor.page.goto(`/editor/${id}`);
    await expect(editor.page.locator('.react-flow__node')).toHaveCount(6);
    await closeInspector(editor.page);
    const toggle = editor.page.getByRole('switch', { name: 'Ativo', exact: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(toggle).not.toHaveAttribute('aria-disabled', 'true');
    await expect(editor.page.locator('.status-dev')).toHaveText(/Editor/);

    // Desligar pede confirmação; "Cancelar" mantém o fluxo ligado.
    await toggle.click();
    const confirm = editor.page.getByRole('dialog', { name: `Desativar “${name}”?` });
    await expect(confirm).toContainText('só o proprietário poderá ativar este fluxo de novo');
    await confirm.getByRole('button', { name: 'Cancelar' }).click();
    await expect(confirm).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await editor.page.getByRole('dialog').getByRole('button', { name: 'Desativar fluxo' }).click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(editor.page.getByRole('status').filter({ hasText: 'até o proprietário ativá-lo' })).toBeVisible();
    // Desligado, o editor não religa: indisponível no Tab, com o motivo lido pelo leitor de tela.
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await expect(toggle).toHaveAccessibleDescription(OWNER_ONLY);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    // A API também recusa: 403 com o código próprio.
    const row = await (await editor.page.request.get(`/api/workflows/${id}`)).json();
    expect(row.active).toBe(false);
    const refused = await editor.page.request.post(`/api/workflows/${id}/activate`, {
      headers,
      data: { activationRevision: row.activationRevision },
    });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).code).toBe('ACTIVATION_OWNER_ONLY');
    await noHorizontalScroll(editor.page);

    // Lista do projeto: o interruptor do editor também fica indisponível com o motivo.
    await editor.page.goto(`/projetos/${row.projectId}`);
    await editor.page.getByRole('textbox', { name: 'Buscar fluxos' }).fill(name);
    const compact = editor.page.getByRole('switch', { name: `Ativo: ${name}` });
    await expect(compact).toHaveAttribute('aria-checked', 'false');
    await expect(compact).toHaveAttribute('aria-disabled', 'true');
    await expect(compact).toHaveAccessibleDescription(OWNER_ONLY);
    await noHorizontalScroll(editor.page);
    expect(editorErrors).toEqual([]);
  } finally {
    await editor.context.close();
  }

  // O proprietário religa (sem confirmação).
  await page.reload();
  await closeInspector(page);
  await expect(ownerToggle).toHaveAttribute('aria-checked', 'false');
  await expect(ownerToggle).not.toHaveAttribute('aria-disabled', 'true');
  await ownerToggle.click();
  await expect(ownerToggle).toHaveAttribute('aria-checked', 'true');
  expect((await (await page.request.get(`/api/workflows/${id}`)).json()).active).toBe(true);
  expect(errors).toEqual([]);
});

test('parar uma e várias execuções; Cancelada, Em andamento e Quebrada nas listas', async ({ page }, info) => {
  test.setTimeout(150000);
  const errors = watchErrors(page);
  await openSession(page);
  const flowName = `Parar ${info.project.name} ${Date.now()}`;
  const flow = await createPublished(page, flowName);
  await execute(page, flow.id, 'Ana Parada');
  await execute(page, flow.id, 'Bruno Lote');

  // Aba Execuções do fluxo: "Parar" numa linha vira "Cancelada" sem recarregar.
  await page.goto(`/editor/${flow.id}?view=runs`);
  const rows = page.locator('.vx-flow-runs-list > li');
  await expect(rows).toHaveCount(2);
  const ana = rows.filter({ hasText: 'Ana Parada' });
  await expect(ana.locator('.vx-status')).toHaveText(/Na fila/);
  await ana.getByRole('button', { name: 'Parar', exact: true }).click();
  await expect(ana.locator('.vx-status')).toHaveText(/Cancelada/);
  await expect(page.getByRole('status').filter({ hasText: 'Execução parada.' })).toBeVisible();
  await expect(ana.getByRole('button', { name: 'Parar', exact: true })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Estado', exact: true }).selectOption('CANCELED');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Ana Parada');
  await expect(rows.first().locator('.vx-status')).toHaveAttribute('title', /Parada por uma pessoa/);
  await noHorizontalScroll(page);

  // Lista global filtrada pelo fluxo: parar em lote com a escolha de estados.
  await page.goto('/execucoes');
  await page.getByRole('combobox', { name: 'Fluxo', exact: true }).selectOption({ label: flowName });
  const cards = page.locator('.run-card');
  await expect(cards).toHaveCount(2);
  await page.getByRole('button', { name: 'Parar execuções (1)' }).click();
  const many = page.getByRole('dialog', { name: 'Parar execuções' });
  await expect(many.getByRole('checkbox', { name: 'Na fila (1)' })).toBeChecked();
  await expect(many.getByRole('checkbox', { name: 'Em andamento (0)' })).toBeDisabled();
  await expect(many.getByRole('checkbox', { name: 'Aguardando (0)' })).not.toBeChecked();
  await expect(many).toContainText(`Fluxo: “${flowName}”`);
  await many.getByRole('button', { name: 'Parar 1 execução' }).click();
  await expect(many).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: '1 execução parada.' })).toBeVisible();
  await expect(cards.filter({ hasText: 'Bruno Lote' }).locator('.vx-status')).toHaveText(/Cancelada/);
  await expect(page.getByRole('button', { name: /^Parar execuções/ })).toHaveCount(0);

  // Uma terceira reservada pelo runtime fica RUNNING: aparece primeiro, sob "Em andamento".
  const running = await execute(page, flow.id, 'Carla Rodando');
  await putFirst(running.id);
  expect((await reserveExecution(db))?.id).toBe(running.id);
  await expect(page.getByRole('heading', { name: 'Em andamento', exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'Histórico', exact: true })).toBeVisible();
  await expect(cards.first()).toContainText('Carla Rodando');
  await expect(cards.first().locator('.vx-status')).toHaveText(/Em andamento/);
  await expect(cards).toHaveCount(3);
  await cards.first().getByRole('button', { name: 'Parar', exact: true }).click();
  await expect(cards.filter({ hasText: 'Carla Rodando' }).locator('.vx-status')).toHaveText(/Cancelada/);
  await expect(page.getByRole('heading', { name: 'Em andamento', exact: true })).toHaveCount(0);

  // Uma quarta vira Quebrada: o processador parou no meio da etapa (lease vencido, uma tentativa).
  const crashed = await execute(page, flow.id, 'Davi Quebrado');
  await putFirst(crashed.id, 60000, { maxAttempts: 1 });
  expect((await reserveExecution(db, 1))?.id).toBe(crashed.id);
  await new Promise((resolve) => setTimeout(resolve, 80));
  await reserveExecution(db);
  expect((await db.execution.findUniqueOrThrow({ where: { id: crashed.id } })).status).toBe('CRASHED');
  const broken = cards.filter({ hasText: 'Davi Quebrado' });
  await expect(broken.locator('.vx-status')).toHaveText(/Quebrada/, { timeout: 15000 });
  await expect(broken.locator('.vx-status')).toHaveAttribute('title', /Falha do sistema/);
  await expect(broken).toContainText('processamento interrompido várias vezes');
  await expect(broken.getByRole('button', { name: 'Repetir', exact: true })).toBeVisible();
  // Quebrada tem ícone próprio (não só a cor de Falhou).
  await expect(broken.locator('.vx-status svg')).toHaveClass(/server-crash/);
  if (info.project.name === 'mobile') await cards.first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `docs/validation/executions-control-${info.project.name}.png` });

  // O resultado mostra o detalhe da quebra e de quem parou.
  await broken.getByRole('button', { name: 'Consultar resultado' }).click();
  const result = page.getByRole('region', { name: 'Resultado da execução real' });
  await expect(result.getByTestId('execution-crashed')).toContainText('O processador parou no meio da etapa');
  await page.getByRole('button', { name: 'Fechar janela' }).click();
  await cards.filter({ hasText: 'Carla Rodando' }).getByRole('button', { name: 'Consultar resultado' }).click();
  await expect(result.getByTestId('execution-canceled')).toContainText(/Parada por .+ em /);
  await page.getByRole('button', { name: 'Fechar janela' }).click();
  await noHorizontalScroll(page);
  expect(errors).toEqual([]);
});

test('repetir a partir do bloco com falha e painel de logs no editor', async ({ page }, info) => {
  test.setTimeout(180000);
  const mobile = info.project.name === 'mobile';
  const errors = watchErrors(page);
  await openSession(page);
  const flow = await createPublished(page, `Repetir ${info.project.name} ${Date.now()}`);
  const original = await execute(page, flow.id, 'Marina Repete');
  await putFirst(original.id);
  const failed = await waitForExecution(original.id);
  expect(failed.status).toBe('FAILED');
  expect(failed.errorCode).toBe('ASSIGNMENT_CONFIGURATION_REQUIRED');

  // Antes de abrir o editor (sem conflito com o salvamento automático): corrige a equipe e publica a v2.
  const row = await (await page.request.get(`/api/workflows/${flow.id}`)).json();
  const draft = {
    ...row.draft,
    nodes: row.draft.nodes.map((node: { id: string; config: object }) =>
      node.id === 'assign' ? { ...node, config: { ...node.config, team: 'membership:dev-owner' } } : node,
    ),
  };
  const saved = await page.request.patch(`/api/workflows/${flow.id}`, {
    headers,
    data: { revision: row.revision, draft },
  });
  expect(saved.ok()).toBe(true);
  const v2 = await page.request.post(`/api/workflows/${flow.id}/publish`, {
    headers,
    data: { revision: (await saved.json()).revision },
  });
  expect((await v2.json()).number).toBe(2);

  await page.goto(`/editor/${flow.id}`);
  await expect(page.locator('.react-flow__node')).toHaveCount(6);
  await closeInspector(page);
  await page.locator('.durable-editor-status').getByRole('button', { name: /Falhou · Marina Repete/ }).click();
  const panel = page.getByRole('region', { name: 'Resultado da execução real' });
  await expect(panel).toHaveAttribute('data-status', 'FAILED');
  // Execução terminada: o painel escolhe a primeira etapa que falhou.
  const selected = panel.locator('.log-step.is-selected');
  await expect(selected).toContainText('Atribuir SDR');
  await expect(panel.locator('.log-details')).toContainText('Atribuir SDR');
  await expect(page.getByTestId('block-assign')).toHaveAttribute('data-state', 'failed');

  // Teclado: K vai para a etapa anterior, Enter abre o detalhe do bloco e Esc fecha.
  await selected.locator('.vx-log-select').focus();
  await page.keyboard.press('k');
  await expect(selected).toContainText('Qualificar oportunidade');
  await expect(selected.locator('.vx-log-select')).toBeFocused();
  await page.keyboard.press('End');
  await expect(selected).toContainText('Atribuir SDR');
  await page.keyboard.press('Home');
  await page.keyboard.press('j');
  await expect(selected).toContainText('Qualificar oportunidade');
  await page.keyboard.press('Enter');
  const detail = page.getByRole('dialog', { name: 'Detalhes do bloco: Qualificar oportunidade' });
  await expect(detail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detail).toBeHidden();
  await expect(selected.locator('.vx-log-select')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel.locator('.log-step.is-selected')).toHaveCount(0);
  // Entrada e Saída somente leitura: nenhum campo arrastável no painel.
  await panel.locator('.log-step').filter({ hasText: 'Atribuir SDR' }).locator('.vx-log-select').click();
  if (mobile) await expect(panel.getByRole('tab', { name: 'Dados' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.log-details .ndv-pane')).toHaveCount(2);
  await expect(panel.locator('.log-details .ndv-key.draggable')).toHaveCount(0);
  if (mobile) await panel.getByRole('tab', { name: 'Etapas' }).click();
  await noHorizontalScroll(page);
  await page.screenshot({ path: `docs/validation/execution-logs-${info.project.name}.png` });

  // Repetir: escolhe a versão 2; o painel passa a mostrar a repetição na fila.
  await panel.getByRole('button', { name: 'Repetir', exact: true }).click();
  const retry = page.getByRole('dialog', { name: 'Repetir execução' });
  await expect(retry).toContainText('Recomeça de “Atribuir SDR” com os dados guardados.');
  await expect(retry).toContainText('pode repetir uma ação externa');
  const latest = retry.getByRole('radio', { name: 'Versão publicada mais recente (versão 2)' });
  await expect(latest).toBeChecked();
  await expect(retry.getByRole('radio', { name: 'Versão original (versão 1)' })).toBeEnabled();
  const created = page.waitForResponse(
    (r) => r.url().endsWith(`/api/executions/${original.id}/retry`) && r.request().method() === 'POST',
  );
  await retry.getByRole('button', { name: 'Repetir execução' }).click();
  const retried = (await (await created).json()) as { execution: { id: string } };
  await expect(retry).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Repetição criada.' })).toBeVisible();
  await expect(panel).toHaveAttribute('data-status', 'QUEUED');
  await expect(panel.locator('.vx-run-tag').filter({ hasText: 'Repetição' })).toBeVisible();
  await expect(panel).toContainText('versão publicada mais recente');

  // Processada fora da tela, a repetição aparece "Concluída" sozinha (consulta de 2 s).
  await putFirst(retried.execution.id);
  expect((await waitForExecution(retried.execution.id)).status).toBe('COMPLETED');
  await expect(panel).toHaveAttribute('data-status', 'COMPLETED', { timeout: 15000 });
  await expect(panel.locator('.vx-status')).toHaveText(/Concluída/);
  await expect(page.getByTestId('block-assign')).toHaveAttribute('data-state', 'success');

  // "Ver original" troca a execução exibida; a original mostra "Repetida" e "Ver repetição".
  await panel.getByRole('button', { name: 'Ver original' }).click();
  await expect(panel).toHaveAttribute('data-status', 'FAILED');
  await expect(panel.locator('.vx-run-tag').filter({ hasText: 'Repetida' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Repetir', exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Ver repetição' }).click();
  await expect(panel).toHaveAttribute('data-status', 'COMPLETED');

  // Altura pelo teclado, lembrada depois de recarregar.
  const handle = page.getByRole('separator', { name: 'Altura do painel de logs' });
  const before = Number(await handle.getAttribute('aria-valuenow'));
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(handle).toHaveAttribute('aria-valuenow', String(before + 48));
  const box = await panel.boundingBox();
  expect(Math.round(box!.height)).toBeGreaterThan(before + 20);
  await page.reload();
  await closeInspector(page);
  await page.locator('.durable-editor-status').getByRole('button', { name: /Concluída · Marina Repete/ }).click();
  await expect(handle).toHaveAttribute('aria-valuenow', String(before + 48));
  // Recolher mostra só o cabeçalho; o estado também é lembrado.
  await panel.getByRole('button', { name: 'Recolher painel de logs' }).click();
  await expect(panel.locator('.log-step')).toHaveCount(0);
  await page.reload();
  await closeInspector(page);
  await page.locator('.durable-editor-status').getByRole('button', { name: /Concluída · Marina Repete/ }).click();
  await expect(panel.getByRole('button', { name: 'Expandir painel de logs' })).toHaveAttribute('aria-expanded', 'false');
  await panel.getByRole('button', { name: 'Expandir painel de logs' }).click();
  await expect(panel.locator('.log-step').first()).toBeVisible();
  await noHorizontalScroll(page);
  expect(errors).toEqual([]);
});

test('atualização automática pausa com a aba oculta e pode ser desligada', async ({ page }, info) => {
  test.setTimeout(120000);
  const errors = watchErrors(page);
  await openSession(page);
  const flowName = `Atualizar ${info.project.name} ${Date.now()}`;
  const flow = await createPublished(page, flowName);
  const queued = await execute(page, flow.id, 'Elisa Atual');
  await page.reload();
  await page.getByRole('combobox', { name: 'Fluxo', exact: true }).selectOption({ label: flowName });
  const card = page.locator('.run-card').filter({ hasText: 'Elisa Atual' });
  await expect(card.locator('.vx-status')).toHaveText(/Na fila/);
  await expect(card).toContainText('na fila há');
  let searches = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/executions/search')) searches++;
  });
  const setVisibility = (state: 'hidden' | 'visible') =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  // Aba oculta: nenhuma consulta.
  await setVisibility('hidden');
  searches = 0;
  await page.waitForTimeout(6000);
  expect(searches).toBe(0);
  // Aba visível de novo: consulta na hora.
  await setVisibility('visible');
  await expect.poll(() => searches, { timeout: 1500 }).toBeGreaterThan(0);
  // Com a atualização desligada, para.
  await page.getByRole('checkbox', { name: 'Atualizar automaticamente' }).uncheck();
  await page.waitForTimeout(500);
  searches = 0;
  await page.waitForTimeout(6000);
  expect(searches).toBe(0);
  await page.getByRole('checkbox', { name: 'Atualizar automaticamente' }).check();

  // Parada por fora (outra aba, outra pessoa): a lista mostra sem clique.
  const stopped = await page.request.post(`/api/executions/${queued.id}/stop`, { headers, data: {} });
  expect(stopped.status()).toBe(201);
  await expect(card.locator('.vx-status')).toHaveText(/Cancelada/, { timeout: 10000 });
  await noHorizontalScroll(page);
  expect(errors).toEqual([]);
});

test('API antiga sem parar e repetir: aviso claro e a tela continua usável', async ({ page }, info) => {
  test.setTimeout(150000);
  const errors = watchErrors(page);
  await openSession(page);
  const flow = await createPublished(page, `API antiga ${info.project.name} ${Date.now()}`);
  const failing = await execute(page, flow.id, 'Fabio Falha');
  await putFirst(failing.id);
  expect((await waitForExecution(failing.id)).status).toBe('FAILED');
  await execute(page, flow.id, 'Gina Fila');
  await page.route('**/api/executions/*/stop', (route) =>
    route.fulfill({ status: 404, json: { message: 'Cannot POST', statusCode: 404 } }),
  );
  await page.route('**/api/executions/*/retry', (route) =>
    route.fulfill({ status: 404, json: { message: 'Cannot POST', statusCode: 404 } }),
  );

  // Repetir com a rota ausente: mensagem e as ações somem até recarregar.
  await page.goto(`/editor/${flow.id}?view=runs`);
  const rows = page.locator('.vx-flow-runs-list > li');
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'Fabio Falha' }).getByRole('button', { name: 'Repetir', exact: true }).click();
  await page.getByRole('dialog', { name: 'Repetir execução' }).getByRole('button', { name: 'Repetir execução' }).click();
  await expect(page.getByRole('alert').filter({ hasText: UNSUPPORTED })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.vx-run-actions')).toHaveCount(0);

  // Recarregada, a tela oferece de novo; parar com a rota ausente também avisa e esconde.
  await page.reload();
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'Gina Fila' }).getByRole('button', { name: 'Parar', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: UNSUPPORTED })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Parar', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Parar execuções/ })).toHaveCount(0);
  // Continua usável: filtros, troca de aba e escolher uma execução para o canvas.
  await page.getByRole('combobox', { name: 'Estado', exact: true }).selectOption('FAILED');
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole('button', { name: /Ver no editor/ }).click();
  await expect(page.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');
  await closeInspector(page);
  await expect(page.getByRole('region', { name: 'Resultado da execução real' })).toHaveAttribute(
    'data-status',
    'FAILED',
  );
  await expect(page.getByRole('region', { name: 'Resultado da execução real' }).locator('.vx-run-actions')).toHaveCount(0);
  await noHorizontalScroll(page);
  expect(errors).toEqual([]);
});
