# AI Customer Support

MVP de atendimento para uma loja virtual de roupas. A API valida o vínculo entre o usuário e o pedido, salva a mensagem no PostgreSQL e usa o Gemini para classificar e resumir a solicitação. Um mapeamento fixo atribui o departamento responsável.

**Primeira versão funcional do atendimento nas sete categorias.** O cliente pode iniciar uma conversa sobre um pedido, receber orientação automática e ter o caso sinalizado para atendimento humano. O encaminhamento termina na fila de revisão, consultável pela API.

Interface, notificações e chat em tempo real com atendente ficam para uma versão futura.

## Fluxo de atendimento

1. O cliente escolhe um pedido e envia a primeira mensagem. O backend confere o vínculo entre `userId` e `orderId` e salva a fala antes de chamar o Gemini.
2. O Gemini classifica a solicitação. O backend usa a categoria para escolher o fluxo e salva a primeira resposta ou o aviso de revisão no mesmo `POST`.
3. As próximas falas vão para `/messages`. Em uma conversa ativa, o Gemini pode responder com os dados disponíveis, fazer uma pergunta ou indicar revisão humana.
4. Quando encaminha o caso, o backend registra `NEEDS_REVIEW`, salva um aviso para o cliente e interrompe as respostas automáticas. As novas falas continuam no histórico.

| Categoria | Departamento | Atendimento |
| --- | --- | --- |
| `DELIVERY` | Logística | Informa status e previsão usando os dados do pedido. Se constar como entregue e o cliente disser que não recebeu, pode pedir uma verificação ou encaminhar para investigação. Depois de quatro respostas automáticas, a próxima fala aciona revisão. |
| `EXCHANGE_OR_RETURN` | Pós-venda | Usa o prazo de sete dias corridos da loja fictícia, calculado pelo backend a partir da data de entrega. Orienta quando o pedido está no prazo, informa quando não pode confirmar e sinaliza revisão se o cliente insistir ou pedir uma exceção. |
| `DAMAGED_PRODUCT` | Pós-venda | Pergunta qual foi o dano se faltar detalhe e encaminha para avaliação quando o relato estiver claro. |
| `PRODUCT_NOT_AS_DESCRIBED` | Pós-venda | Pergunta o que veio diferente do anúncio se faltar detalhe e encaminha para avaliação quando o relato estiver claro. |
| `BILLING` | Financeiro | Encaminha diretamente após a triagem e devolve uma mensagem fixa. Usa o Gemini apenas para classificar e resumir. |
| `ORDER_CHANGE_OR_CANCELLATION` | Atendimento | Pode pedir um detalhe quando o pedido estiver em preparação. No encaminhamento, informa o status registrado. A alteração ou o cancelamento ficam para avaliação humana. |
| `OTHER` | Atendimento | Pede contexto se a mensagem for vaga, responde a elogios ou agradecimentos e encaminha solicitações que exigem dados ou ações indisponíveis. |

Use `GET /support-requests?replyStatus=NEEDS_REVIEW` para consultar a fila. O campo `reviewReason` identifica pedido explícito de atendente (`HUMAN_REQUESTED`), necessidade de investigação (`INVESTIGATION_REQUIRED`), limite de respostas de entrega (`TURN_LIMIT_REACHED`) ou revisão financeira (`BILLING_REVIEW_REQUIRED`).

## Rodar localmente

O projeto usa Bun, TypeScript, Hono, Zod, Prisma ORM 7, PostgreSQL e Gemini 3.1 Flash-Lite. Os testes locais usam usuários e pedidos fictícios. O `userId` enviado na requisição simula a identidade do cliente.

Crie um `.env` na raiz com a URL do seu PostgreSQL e a chave da API do Gemini.

```dotenv
DATABASE_URL="postgresql://support_app:SUA_SENHA@127.0.0.1:5433/customer_support"
GEMINI_API_KEY="SUA_CHAVE"
```

Com o banco rodando, instale as dependências, aplique as migrations, gere o Prisma Client e carregue os dados fictícios com a seed disponível.

```powershell
bun install
bunx --bun prisma migrate deploy
bunx --bun prisma generate
bun run prisma/seed.ts
bun run dev
```

A API usa `http://localhost:3000` por padrão. Se configurar `PORT=4004` para rodar junto com o Next.js, use `http://localhost:4004` nos exemplos.

## Rotas

| Método | Rota | Uso |
| --- | --- | --- |
| `GET` | `/health` | Consultar o status da API |
| `GET` | `/users` | Listar os usuários com `id`, `name` e `avatar`, ordenados por nome |
| `GET` | `/users/:userId/orders` | Listar os pedidos do usuário, incluindo `image` |
| `POST` | `/support-requests` | Criar uma solicitação e devolver a primeira resposta ou o aviso de revisão |
| `GET` | `/support-requests` | Listar solicitações, com filtro opcional `replyStatus` |
| `GET` | `/support-requests/:id` | Consultar a solicitação e seu histórico |
| `POST` | `/support-requests/:id/messages` | Registrar outra fala e responder se o atendimento automático estiver ativo |
| `POST` | `/support-requests/:id/draft-reply` | Tentar gerar uma resposta para uma conversa já classificada |
| `POST` | `/support-requests/:id/retry` | Repetir uma triagem que ficou `FAILED` |

### Exemplo de conversa com `curl`

O exemplo usa a Marina, criada pelo seed, e o pedido `PED-1002`, que consta como entregue.

1. Liste os usuários, escolha a Marina e copie o `id` do `PED-1002` na lista de pedidos dela.

   ```powershell
   curl.exe http://localhost:3000/users
   curl.exe http://localhost:3000/users/7fb43c27-bb18-457a-a0a9-518383e96b28/orders
   ```

2. Substitua `ORDER_ID` pelo ID do pedido. O retorno traz o ID da solicitação e a primeira resposta em `reply`.

   ```powershell
   '{"userId":"7fb43c27-bb18-457a-a0a9-518383e96b28","orderId":"ORDER_ID","message":"Meu pedido aparece como entregue, mas eu nunca recebi."}' |
       curl.exe --json '@-' http://localhost:3000/support-requests
   ```

3. Leia a primeira resposta e substitua `REQUEST_ID` pelo ID retornado no passo anterior para continuar a conversa.

   ```powershell
   '{"message":"Falei com a portaria, com os vizinhos e com todo mundo de casa. Nenhuma dessas pessoas recebeu o pacote."}' |
       curl.exe --json '@-' http://localhost:3000/support-requests/REQUEST_ID/messages
   ```

4. Se o retorno indicar `NEEDS_REVIEW`, consulte o caso na fila.

   ```powershell
   curl.exe 'http://localhost:3000/support-requests?replyStatus=NEEDS_REVIEW'
   ```

Se a **triagem** falhar, a solicitação fica `FAILED` e pode ser reprocessada em `/retry`. Se a **resposta automática** falhar depois da triagem, a fala fica salva e o retorno pode trazer `replyError`, como `REPLY_UNAVAILABLE`. Use `/draft-reply` para tentar gerar a resposta sem reenviar a mensagem.

## Testes

A última execução passou com **46 testes de integração**. A suíte usa o PostgreSQL indicado por `DATABASE_URL` e simula o Gemini para verificar a triagem, as respostas, as falhas e os encaminhamentos nas sete categorias. Use um banco de desenvolvimento com as migrations aplicadas.

```powershell
bun test tests/integration/support-requests.test.ts
```

Os cinco testes unitários da política de troca cobrem o primeiro e o último dia do prazo, a entrada no oitavo dia e datas ausentes ou futuras.

```powershell
bun test src/routes/support-requests/support-requests.exchange-policy.test.ts
```

O script de entrega usa o Gemini real para avaliar quatro cenários que cobrem consulta de status, primeiro relato de não recebimento, investigação e pedido de atendimento humano.

```powershell
bun run scripts/test-delivery-reply.ts
```

A avaliação de triagem usa o Gemini real com uma mensagem de cada categoria. Ela compara categoria e departamento e imprime os resumos para revisão. Defina `RUN_GEMINI_EVAL=1` para ativá-la.

```powershell
$env:RUN_GEMINI_EVAL = '1'
bun test tests/evaluation/triage.test.ts
Remove-Item Env:RUN_GEMINI_EVAL
```
