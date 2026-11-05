
# API local — fatia 1

Base `http://127.0.0.1:4000`. O Next encaminha `/api/*` pela mesma origem. Todas as rotas, exceto health, exigem sessão local. Escritas exigem `x-eimax-client: workspace` e origem permitida, quando enviada.

| Método / rota | Permissão | Comportamento |
| --- | --- | --- |
| GET /health | Pública | Estado local, execução real indisponível |
| GET /me | Membership válida | Empresa e papel resolvidos no servidor |
| GET /workflows | owner/editor/viewer | Lista restrita à empresa da sessão |
| POST /workflows | owner/editor | `{template: "sdr", name}` cria cópia |
| GET /workflows/:id | owner/editor/viewer | Rascunho, revisão e metadados de versões |
| PATCH /workflows/:id | owner/editor | `{revision, draft}`; conflito retorna 409 |
| POST /workflows/:id/publish | owner | `{revision}`; valida semântica, serializa publicação, snapshot imutável |
| POST /workflows/:id/activate | owner | `{activationRevision}`; valida a versão publicada mais recente e liga os gatilhos. Editor: 403 `{code: "ACTIVATION_OWNER_ONLY"}`; viewer: 403 genérico. Erro de ativação: 422, salvo no fluxo (veja abaixo) |
| POST /workflows/:id/deactivate | owner/editor | `{activationRevision}`; desliga todos os gatilhos do fluxo e limpa o erro de ativação |
| GET /executions, /workflows/:id/executions, /projects/:id/executions | owner/editor/viewer | Até 50 execuções, mais novas primeiro (`ExecutionListItem[]`) |
| GET /executions/search, /projects/:id/executions/search | owner/editor/viewer | Busca paginada, em andamento primeiro (veja abaixo) |
| GET /executions/:id | owner/editor/viewer | Detalhe (`ExecutionDetail`): repetições e se dá para repetir |
| POST /executions/:id/stop | owner/editor | Sem corpo (ou `{}`); para uma execução na fila, em andamento ou aguardando |
| POST /executions/stop | owner/editor | `{statuses, projectId?, workflowId?, from?, until?}`; para em lote, até 200 por chamada |
| POST /executions/:id/retry | owner/editor | `{mode: "original" \| "current"}`; repete a partir do bloco que falhou |
| GET /workflows/:id/versions/:number | owner/editor/viewer | Snapshot imutável, escopo por empresa |
| POST /workflows/:id/simulate | owner/editor | `{revision, lead, targetNodeId?}`; interpreta grafo e persiste logs seguros. Com `targetNodeId`, só até o bloco (veja abaixo) |
| GET /workflows/:id/simulations | owner/editor/viewer | Histórico deste processo |
| GET /simulations | owner/editor/viewer | Últimas 50 simulações da empresa |
| GET /opt-outs?status= | owner/editor/viewer | Outbox de descadastro (SAIR) da empresa: até 200 registros, sem tokens nem conversas |
| GET /opt-outs/status | owner/editor/viewer | Contagens por status e se existe mapeamento Esfera para a empresa |
| POST /opt-outs | owner/editor | `{phone, note?}` descadastro manual; vira evento `MANUAL` e revoga consentimento dos leads do número |
| POST /opt-outs/:id/resolve | owner/editor | `{decision: CONFIRM\|DISMISS, expectedUpdatedAt}` decide um pedido ambíguo em `REVIEW`; conflito 409 |
| POST /opt-outs/:id/retry | owner | `{expectedUpdatedAt}` reenfileira uma entrega `FAILED` |

## Ativo e inativo por fluxo (migração 20)

`Workflow` ganhou `active` (padrão `true`, então todo fluxo que já recebia eventos continua recebendo), `activationError`, `activeChangedAt` e `activationRevision`; `Simulation` ganhou `targetNodeId` e `reachedTarget`. `GET /workflows`, `GET /workflows/:id` e `GET /projects/:id/workflows` devolvem `active`, `activationRevision` e `activationError`. Um fluxo só recebe eventos quando está ativo **e** tem versão publicada; os eventos usam sempre a versão publicada mais recente.

- `POST /workflows/:id/activate` e `POST /workflows/:id/deactivate` recebem `{activationRevision}` (revisão otimista própria do interruptor; conflito 409), resolvem a empresa pela sessão (outra empresa: 404) e recusam viewer (403). A troca incrementa só `activationRevision`; a revisão do rascunho não muda, então editar em outra aba não conflita. Resposta: `{id, activationRevision, active, activationError, activeChangedAt, activeVersion: {id, number} | null}`.
- Só o proprietário reativa (decisão do dono, 29/10): o editor desativa, mas ao ativar recebe 403 `{message: "Só o proprietário pode ativar um fluxo desativado. Peça ao proprietário da organização para ativá-lo.", code: "ACTIVATION_OWNER_ONLY"}`, verificado antes de qualquer leitura (nem o corpo é validado) e sem mudar `activationRevision`. O viewer continua com o 403 genérico do guard.
- Ativar sem versão publicada: 400. Fluxo ou projeto arquivado: 400. Arquivar um fluxo (`POST /workflows/:id/archive` ou `/archive-revision`) desliga o fluxo na mesma escrita; restaurar não religa. Fluxo arquivado é recusado no ingresso como inativo, inclusive se arquivado por um escritor antigo que não desligou o interruptor.
- Erro de ativação: 422 `{message, code: "ACTIVATION_FAILED", activationError, workflow}`. O fluxo fica inativo e `activationError` = `{code, message, action, nodeId?, at}` fica gravado até a próxima ativação bem-sucedida ou uma desativação. Códigos: `TRIGGER_MISSING`, `VERSION_INVALID`, `WEBHOOK_CREDENTIAL_MISSING`, `WHATSAPP_ACCOUNT_MISSING`, `WHATSAPP_ACCOUNT_QUARANTINED`, `WHATSAPP_ACCOUNT_UNAVAILABLE`, `EMAIL_ACCOUNT_UNAVAILABLE`, `WHATSAPP_TEMPLATE_NOT_APPROVED`, `TRIGGER_UNSUPPORTED`, `CONNECTIONS_INVALID`. O caminho do webhook é o ID do fluxo e cada fluxo tem um único gatilho, então não há conflito de caminho a verificar hoje.
- Fluxo inativo: `POST /webhooks/:workflowId` (depois da autenticação; sem credencial continua 401) e `POST /workflows/:id/execute` respondem 409 `{code: "WORKFLOW_INACTIVE"}` sem criar lead nem execução; o webhook fica no log de ingresso com o código `WORKFLOW_INACTIVE`. Um `x-eimax-event-key` já processado também recebe 409 enquanto o fluxo estiver inativo. Mensagens de WhatsApp não são roteadas para fluxo inativo; se o fluxo foi desativado depois do roteamento, o worker marca o evento `IGNORED`/`WORKFLOW_INACTIVE` (ou `COMPLETED`/`SOME_WORKFLOWS_INACTIVE` quando outro fluxo roteado segue ativo). A checagem final fica em `enqueueInTransaction` com `FOR SHARE` na linha do fluxo; ela lança antes de qualquer escrita, e o inbox bloqueia todas as linhas roteadas e pula por fluxo, sem derrubar o evento. Um evento já roteado usa a versão fixada no roteamento. O descadastro (SAIR) é capturado antes e nunca é desfeito pelo estado de um fluxo.

## Testar até um bloco

`POST /workflows/:id/simulate` com `targetNodeId` roda a mesma simulação sem efeitos externos, mas só no trecho entre o gatilho e o bloco escolhido, com o lead enviado. O servidor confere que o bloco existe no rascunho salvo e é alcançável a partir do gatilho (senão 400). Só o trecho precisa estar válido: blocos depois do alvo, blocos soltos e o ramo de condição que não leva ao alvo não impedem o teste. A resposta acrescenta `targetNodeId` e `reachedTarget` (falso quando o lead segue um ramo que não chega ao bloco). Fica registrada como simulação, com `targetNodeId` e `reachedTarget` no histórico (`GET /workflows/:id/simulations`); nenhuma execução real é criada.

## Busca paginada de execuções

`GET /executions/search` e `GET /projects/:id/executions/search` consultam execuções reais da organização da sessão; a segunda rota também restringe ao projeto. Parâmetros opcionais: `page` (inteiro a partir de 1), `workflowId`, `status` (`QUEUED`, `RUNNING`, `SUSPENDED`, `COMPLETED`, `FAILED`, `CANCELED` ou `CRASHED`), `from` e `until` (data e hora ISO 8601 com fuso). O intervalo inclui `from` e exclui `until`. Retornam `ExecutionSearchResult` = `{items, total, page, pageSize, inProgressCount, stoppable}` com 20 registros por página. O navegador traduz os dias escolhidos para o seu fuso local. As rotas antigas permanecem disponíveis.

- Ordem: **em andamento primeiro** (`RUNNING`, depois `QUEUED`, cada grupo por criação e ID decrescentes) e depois o resto por criação e ID decrescentes. Cada grupo é paginado com `skip`/`take` dentro de uma leitura `REPEATABLE READ`, então uma página não repete linhas da outra.
- `inProgressCount`: quantas `RUNNING` e `QUEUED` casam com os filtros (aparecem no começo da página 1). `stoppable`: `{QUEUED, RUNNING, SUSPENDED}`, contagens paráveis com os mesmos filtros (inclusive `status`).
- `GET /workflows/:id/executions` (consultada pelo editor a cada 2 s), `/executions` e `/projects/:id/executions` mantêm a ordem por criação.
- Todas as listas usam o mesmo item (`ExecutionListItem`, tipos em `@eimax/workflow-schema`, `executions.ts`): os campos de antes mais `startedAt`, `failedNodeId`, `retryOfId`, `retryMode`, `retrySuccessId`, `termination`, `canStop` e `canRetry` (calculados para o papel da sessão; `canRetry` é a checagem rápida, a completa fica no detalhe e no POST). Etapas e envios saem só com os campos do tipo.

## Execuções: parar, repetir, cancelada e quebrada (migração 21)

Migração aditiva 21, `202610300021_execution_stop_retry`: `ExecutionStatus` ganha `CANCELED` e `CRASHED`; `Execution` ganha `failedNodeId`, `retryState`, `startState`, `retry_of_id` (FK composta para a execução repetida, mesma empresa e mesmo fluxo), `retryMode` (`original`/`current`), `retry_success_id` e `termination`; o checkpoint aceita o estado `CANCELED`. Nenhum dado é reescrito. Tipos compartilhados em `packages/workflow-schema/src/executions.ts`.

**Estados.** `QUEUED → RUNNING | FAILED | CANCELED | CRASHED`; `RUNNING → QUEUED | SUSPENDED | COMPLETED | FAILED | CANCELED | CRASHED`; `SUSPENDED → QUEUED | FAILED | CANCELED`. `COMPLETED`, `FAILED`, `CANCELED` e `CRASHED` são terminais (o gatilho SQL `validate_execution_transition` recusa sair deles; outras colunas podem mudar, como `retrySuccessId` numa `FAILED`). `FAILED`: um bloco ou uma regra falhou, ou uma configuração (conta, template, gatilho) ficou indisponível. `CANCELED`: parada por uma pessoa. `CRASHED`: falha do sistema, fora dos blocos.

**Parar** (`POST /executions/:id/stop`, owner/editor, sem corpo ou `{}`): resposta 201 `StopExecutionResult` = `{execution, alreadyStopped, canceledDeliveries}`.

- `QUEUED`, `RUNNING` (com lease válido ou vencido) e `SUSPENDED` viram `CANCELED` com `errorCode: "CANCELED_BY_USER"`, `finishedAt`, `durationMs` (se começou), lease limpo e `termination: {kind: "canceled", at, reason: "manual" | "bulk", previousStatus, by: {membershipId, name}, canceledDeliveries}`. O último item `RUNNING` de `attemptHistory` vira `CANCELED`. O checkpoint `WAITING` ou `READY` vira `CANCELED`.
- Na mesma transação, os envios da execução ainda não reservados na outbox (`status = PENDING` e sem `providerMessageId`) viram `FAILED` com `errorCode: "EXECUTION_CANCELED"`; os já `PROCESSING` seguem o fluxo normal. A quantidade sai em `canceledDeliveries`.
- Já `CANCELED`: 201 com `alreadyStopped: true`, sem escrever nada. `COMPLETED`, `FAILED` ou `CRASHED`: 409 `{code: "EXECUTION_NOT_STOPPABLE", status}`. Outra empresa ou inexistente: 404.
- A reserva do worker só pega `QUEUED` ou `RUNNING` com lease vencido, o processamento revalida estado e token com `FOR UPDATE` (uma reserva antiga não grava nada) e a retomada só pega `SUSPENDED` com checkpoint `WAITING`: uma execução cancelada nunca roda.

**Parar em lote** (`POST /executions/stop`, owner/editor): `{statuses: ("QUEUED" | "RUNNING" | "SUSPENDED")[], projectId?, workflowId?, from?, until?}` com a mesma validação de datas da busca (`createdAt` em `[from, until)`); `projectId` de outra empresa responde 404. Para uma a uma, das mais antigas para as mais novas, até 200 por chamada. Resposta 201 `{stopped, notStopped, canceledDeliveries, limitReached}`: `notStopped` conta as que terminaram no meio do caminho, já estavam canceladas ou ficaram presas (`EXECUTION_BUSY`); `limitReached` indica que há mais para parar (chame de novo).

**Repetir** (`POST /executions/:id/retry`, owner/editor, `{mode: "original" | "current"}`): cria uma execução nova `QUEUED` ligada à original (`retryOfId`, `retryMode`), com o mesmo lead e o mesmo `eventData`, e `eventKey = <eventKey da original>#repeticao-<n>`. Ela recomeça no bloco que falhou (`failedNodeId`) com o estado anterior a ele: os blocos já concluídos não rodam de novo e não duplicam etiqueta, aviso nem envio; o bloco que falhou roda de novo e pode repetir o efeito dele. Quando a falha foi antes de qualquer bloco (sistema ou configuração no primeiro segmento), recomeça do gatilho (`retryFromStart` no detalhe). Resposta 201 `RetryExecutionResult` = `{execution, original: {id, status, createdAt, retryMode}}`; quem chama não espera terminar. Quando uma repetição conclui, a original e as anteriores da cadeia sem repetição bem-sucedida recebem `retrySuccessId`.

- `original` usa a mesma versão da execução; `current` usa a versão publicada mais recente e exige que o bloco que falhou exista nela (comparado pelo id do bloco, nunca pelo nome).
- Recusas, todas 409 e nesta ordem: `RETRY_STATUS` (não é `FAILED` nem `CRASHED`; extra `status`), `RETRY_ALREADY_SUCCEEDED` (extra `retrySuccessId`), `RETRY_IN_PROGRESS` (já há repetição na fila, em andamento ou aguardando; extra `retryId`), `RETRY_POINT_MISSING` (execução antiga sem ponto de retomada, espera vencida ou lead removido), `WORKFLOW_INACTIVE` (fluxo inativo ou arquivado, com `FOR SHARE` na linha do fluxo; só o proprietário reativa) e `RETRY_NODE_MISSING` (modo `current`; extras `nodeId` e `versionNumber`). Versão inválida ou conexões indisponíveis (o gatilho não roda de novo, então a conta do gatilho de mensagem não precisa estar conectada): 400 com a mesma mensagem de `POST /workflows/:id/execute`. Duas chamadas simultâneas: a linha da original fica travada, uma recebe 201 e a outra 409 `RETRY_IN_PROGRESS`.
- Corpo de erro: `{message, code, ...extras}`; 404 sem código (`Execução não encontrada.`).

**Detalhe** (`GET /executions/:id`): `ExecutionDetail` = item de lista mais `lead` (e-mail mascarado), `workflow: {id, name, active, archived}`, `version: {id, number}`, `failedNodeName` (nome do bloco na versão da execução), `retryFromStart`, `retryOf`, `retries` (até 20, mais nova primeiro) e `retry: {original, current}`, cada um `{allowed, reason, versionId, versionNumber}` com o motivo da recusa em português (para o leitor: "Somente proprietário ou editor pode repetir execuções.").

**Quebrada (`CRASHED`)**, com `termination: {kind: "crashed", at, detector, errorCode, nodeId, attempts}`:

- `LEASE_EXPIRED`: o lease venceu seguidas vezes até esgotar `maxAttempts` (`errorCode: "ATTEMPTS_EXHAUSTED"`). Antes de esgotar, a execução volta para a fila como antes, porque o segmento é atômico e não deixa efeito parcial.
- `START_FAILURE`: contexto, checkpoint ou estado de repetição ilegível (`errorCode: "EXECUTION_CONTEXT_FAILURE"`).
- `PERSISTENCE_FAILURE`: falha ao gravar o checkpoint (`CHECKPOINT_PERSISTENCE_FAILURE`) ou erro transitório do banco depois de esgotar as tentativas (`DATABASE_TRANSIENT_FAILURE`).
- Falhas de configuração detectadas antes dos blocos (`EMAIL_CONNECTION_UNAVAILABLE`, `WHATSAPP_CONNECTION_UNAVAILABLE`, `WHATSAPP_TEMPLATE_NOT_APPROVED`, `WHATSAPP_CONVERSATION_EVENT_NOT_SUPPORTED`) terminam `FAILED` com esse código (antes saía `EXECUTION_CONTEXT_FAILURE`) e podem ser repetidas depois de resolvidas.
- Nos dois casos o ponto de repetição é o início do segmento: o próximo bloco do checkpoint `READY` (retomada de espera), o início guardado da repetição ou o gatilho. Espera vencida (`WAIT_EXPIRED`) continua `FAILED` e sem ponto de retomada.

**Nunca sai pela API:** `retryState` e `startState` (estado interno de repetição) e, nos envios, `payload` e `deliveryToken` (listas, busca, detalhe, `GET /leads/:id` e `GET /notifications`).

**Divergências conscientes do n8n:**

1. Parar não interrompe um segmento no meio: cada segmento roda numa única transação do PostgreSQL (até 20 s, só efeitos de banco, envios na outbox). A parada trava a linha (`lock_timeout` de 25 s), espera o segmento em andamento gravar e decide pelo estado que encontrar. No n8n o cancelamento é cooperativo entre nós. Se a linha ficar presa mais de 25 s: 409 `EXECUTION_BUSY`.
2. "Fluxo atual" na repetição é a versão publicada mais recente: o VEXOR não executa rascunho.
3. Repetir exige o fluxo ativo (coerente com a regra de que só o proprietário religa um fluxo desligado).
4. A repetição é assíncrona: a API devolve a nova execução na fila.
5. Quebrada só depois de esgotar as tentativas: lease vencido reenfileira antes, porque o segmento não deixa efeito parcial.
6. Parar cancela os envios ainda pendentes na outbox daquela execução.

## Descadastro central VEXOR → Esfera

Toda mensagem **recebida individual** (os parsers já descartam grupos e mensagens próprias) é classificada pelo texto: `SAIR` e equivalentes curtos viram `OPT_OUT` e entram na outbox `OptOutEvent` com status `PENDING`; frases com intenção de saída misturadas a outros pedidos viram `AMBIGUOUS` e ficam em `REVIEW` até um membro decidir. A chave estável do evento é `whatsapp:<connectionId>:<id do provedor>`; o mesmo webhook reentregue não cria um segundo pedido. O histórico ajuda na correlação, mas não é exigido: a captura ocorre mesmo sem workflow roteado ou com a conexão desabilitada. Um `OPT_OUT` também revoga `whatsappConsent` dos leads da mesma organização com aquele número.

O worker (`dispatchNextOptOut`) entrega um evento por vez com `FOR UPDATE SKIP LOCKED`, lease de 60 s e backoff exponencial com teto de 10 min, sem limite de tentativas para falhas de rede/autenticação. O destino vem de `ESFERA_OPTOUT_LINKS_JSON` (organização → `baseUrl`, `companyId`, `token`), nunca da requisição.

Contrato enviado ao Esfera, `POST {baseUrl}/api/optout/events` com `Authorization: Bearer <token de empresa do Esfera>`:

```json
{
  "eventId": "whatsapp:<connectionId>:<providerEventId>",
  "companyId": 1,
  "phone": "+5575988052539",
  "source": "vexor",
  "channel": "whatsapp",
  "classification": "OPT_OUT",
  "reason": "Respondeu \"SAIR\" no WhatsApp (VEXOR)",
  "connectionId": "<connectionId>",
  "receivedAt": "2026-10-27T12:00:00.000Z"
}
```

Resposta do Esfera (ACK só após COMMIT durável): `200 {"ack": true, "eventId": "...", "status": "recorded" | "duplicate", "companyId": 1, "phoneKey": "7588052539", "suppressedContacts": 2}`. `401 unauthorized` e `403 company_mismatch` (token de outra empresa) são repetidos com backoff; `400 invalid_payload` marca `FAILED` para revisão humana; `409 event_id_conflict` (mesmo `eventId` para outra empresa) também é repetido e exige revisão. `GET {baseUrl}/api/optout/status` confere o token sem gravar nada.

Um ID pertencente a outra empresa responde 404 em todas as rotas de recurso. O schema strict recusa `organization_id` enviado no corpo; headers/query de empresa não alteram a membership. Reader não escreve/simula; editor não publica. Sessões inválidas recebem 401; ação sem permissão recebe 403; dados ou semântica inválidos recebem 400 com issues.

Rascunhos podem conter configurações incompletas. Publicação e simulação exigem um gatilho, ausência de ciclos, todos os nós alcançáveis, configurações válidas e ambas as saídas da condição. Estrutura JSON: `schemaVersion:1`, `name`, `nodes`, `edges`. Nó: id/type/name/description/position/config. Aresta: id/source/target/branch opcional true/false. Máximo de 100 nós e 200 arestas.

Nenhuma rota recebe ou executa código arbitrário. Nenhuma ação externa está habilitada. O endpoint de sessão de desenvolvimento existe no Next em `POST /api/development/session`; ele não recebe empresa/papel e não está disponível em produção.

## Projetos (migra??o 18)

Todas as rotas usam organiza??o da sess?o/membership; `organizationId` no corpo ? rejeitado. Leitura: qualquer membro; cria??o/renomea??o/movimenta??o/duplica??o: titular ou editor; arquivar/restaurar: titular. Muta??o existente exige `revision` inteiro positivo e retorna 409 se desatualizada.

- `GET /projects`: projetos ativos e arquivados com `workflowCount` (fluxos n?o arquivados) e `lastActivityAt` real.
- `POST /projects`: `{name, description?, color?, icon?}`; nome normalizado ?nico na organiza??o, inclusive arquivados. Cores: primary/success/neutral; ?cones: folder/workflow/users.
- `GET /projects/:id`, `PATCH /projects/:id`: leitura/edi??o (campos acima + revision).
- `POST /projects/:id/archive` e `/restore`: `{revision}`. Arquivar preserva dados e impede edi??o/cria??o de fluxos pelo contexto do projeto; n?o interrompe execu??es/conex?es existentes.
- `GET /projects/:id/workflows`; `POST /projects/:id/workflows`: `{name, template:"sdr"}`.
- `GET /projects/:id/executions` e `/simulations`: hist?rico restrito aos fluxos atualmente vinculados ao projeto.
- `PATCH /workflows/:id/name`: `{name, revision}`.
- `POST /workflows/:id/move`: `{projectId, revision}`; origem/destino precisam pertencer ? organiza??o e estar ativos.
- `POST /workflows/:id/duplicate`: `{revision, name?, projectId?}`; cria novo rascunho, sem copiar vers?es ou hist?rico da origem.
- `POST /workflows/:id/archive-revision` e `/restore-revision`: `{revision}`.

Integra??es/credenciais continuam compartilhadas pela organiza??o; a aba Credenciais explica esse escopo. Rotas antigas permanecem compat?veis; escritores legados sem projectId recebem Geral pelo banco. Arquivar n?o apaga dados.
