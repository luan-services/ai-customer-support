import { z } from 'zod'
import type { OrderStatus, SupportMessageRole, TriageCategory } from '../../generated/prisma/enums'
import type { getExchangeEligibility } from '../routes/support-requests/support-requests.exchange-policy'
import { triageResultSchema } from '../routes/support-requests/support-requests.triage'
import {
	triageInstructions,
	deliveryDecisionInstructions,
	commonSupportInstructions,
	exchangeDecisionInstructions,
	productIssueInstructions,
	orderChangeInstructions,
	otherSupportInstructions,
} from './gemini.prompts'

/* define qual modelo do gemini será usado na chamada */
const model = 'gemini-3.5-flash-lite'

/* monta a URL da API usando o nome do modelo e a operação generateContent */
const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`
const requestTimeoutMs = 30_000
const retryDelayMs = 500

export class GeminiHttpError extends Error {
	constructor(readonly status: number) {
		super(`Gemini request failed with HTTP ${status}`)
		this.name = 'GeminiHttpError'
	}
}

/* descreve a estrutura da resposta HTTP que este código aceita receber do Gemini, esse schema é usado localmente pelo Zod,
   ele não é enviado ao modelo. */
const geminiResponseEnvelopeSchema = z.object({
	/*
	 * candidates contém as alternativas de resposta geradas pelo modelo.
	 * z.tuple com um único elemento exige exatamente um candidato
	 */
	candidates: z.tuple([
		z.object({
			/*
			 * aceita apenas o motivo de encerramento STOP, que indica
			 * uma conclusão normal da geração.
			 * outros motivos, como interrupção por limite de tokens,
			 * fazem a validação falhar
			 */
			finishReason: z.literal('STOP'),

			/* content contém a mensagem produzida pelo candidato */
			content: z.object({
				/*
				 * uma mensagem é composta por uma lista de partes.
				 * cada parte pode conter texto e uma indicação de que
				 * representa conteúdo de raciocínio do modelo
				 */
				parts: z.array(
					z.object({
						/* optional permite que a propriedade não esteja presente */
						text: z.string().optional(),
						thought: z.boolean().optional(),
					}),
				),
			}),
		}),
	]),
})

const requestGeminiJson = async (
	instructions: string,
	input: string,
	responseJsonSchema: Record<string, unknown>,
) => {
	const apiKey = process.env.GEMINI_API_KEY?.trim();
	if (!apiKey) {
		throw new Error('GEMINI_API_KEY is required')
	}

	const deadline = performance.now() + requestTimeoutMs
	const signal = AbortSignal.timeout(requestTimeoutMs)
	const requestOptions: RequestInit = {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': apiKey,
		},
		redirect: 'error',
		signal,

		/* converte o objeto JavaScript abaixo em uma string JSON para envio */
		body: JSON.stringify({
			/*
			 * envia as instruções gerais definidas acima que orientam o comportamento do modelo.
			 */
			systemInstruction: {
				parts: [{ text: instructions }],
			},

			/*
			 * contents é a lista de mensagens enviadas ao modelo.
			 * role identifica quem enviou a mensagem.
			 * aqui há uma mensagem do usuário com uma única parte de texto
			 */
			contents: [
				{
					role: 'user',
					parts: [{ text: input }],
				},
			],

			/* configura como o modelo deve gerar a resposta */
			generationConfig: {
				/* solicita apenas uma alternativa de resposta */
				candidateCount: 1,

				/* solicita que o conteúdo gerado esteja no formato JSON */
				responseMimeType: 'application/json',

				/*
				 * descreve o formato desejado do resultado usando JSON Schema.
				 * diferente do schema Zod acima, estas regras são enviadas à API
				 * para orientar e restringir a estrutura gerada pelo modelo
				 */
				responseJsonSchema,
			},
		}),
	}

	let response = await fetch(endpoint, requestOptions)
	// A espera e a segunda tentativa usam o mesmo orçamento da primeira chamada.
	if (response.status === 503 && deadline - performance.now() > retryDelayMs) {
		void response.body?.cancel().catch(() => undefined)
		await Bun.sleep(retryDelayMs)
		if (!signal.aborted && performance.now() < deadline) {
			response = await fetch(endpoint, requestOptions)
		}
	}

	/*
	 * fetch não lança erro automaticamente para status como 400 ou 500.
	 * response.ok é true para status de 200 a 299;
	 * fora desse intervalo, lançamos um erro com o status recebido
	 */
	if (!response.ok) {
		throw new GeminiHttpError(response.status)
	}

	/*
	 * response.json() lê o corpo HTTP e o converte em um valor JavaScript.
	 * parse valida esse valor com Zod e lança um erro se ele não corresponder
	 * à estrutura esperada.
	 * a desestruturação pega o primeiro elemento de candidates
	 * e o coloca na variável candidate
	 */
	const { candidates: [candidate] } = geminiResponseEnvelopeSchema.parse(await response.json())

	/*
	 * extrai o texto da resposta:
	 * filter descarta partes marcadas como raciocínio, com thought: true;
	 * map pega a propriedade text de cada parte restante;
	 * join une os textos em uma única string.
	 * valores undefined, permitidos pelo schema, viram trechos vazios no join
	 */
	const generatedText = candidate.content.parts
		.filter((part) => !part.thought)
		.map((part) => part.text)
		.join('')

	/* rejeita respostas sem texto ou compostas apenas por espaços e quebras de linha */
	if (!generatedText.trim()) {
		throw new Error('Gemini returned no text')
	}

	const result: unknown = JSON.parse(generatedText)
	return result
}

export const analyzeSupportMessage = async (message: string) => {
	const result = await requestGeminiJson(triageInstructions, message, {
		type: 'object',
		properties: {
			category: { type: 'string', enum: triageResultSchema.shape.category.options },
			summary: { type: 'string' },
		},
		required: ['category', 'summary'],
	})

	return triageResultSchema.parse(result)
}

type DeliveryOrder = {
	number: string
	status: OrderStatus
	estimatedDelivery: Date | null
}

type SupportConversationMessage = {
	role: SupportMessageRole
	message: string
}

const formatDeliveryInput = (history: readonly SupportConversationMessage[], order: DeliveryOrder) => {
	return JSON.stringify({
		history: history.map(({ role, message }) => ({ role, message })),
		order: {
			number: order.number,
			status: order.status,
			estimatedDelivery: order.estimatedDelivery?.toISOString().slice(0, 10) ?? null,
		},
	})
}

// Valores aceitos no JSON do Gemini. As mesmas listas são enviadas no schema da requisição.
const supportActionSchema = z.enum([
	'REPLY',
	'ASK_FOR_INFO',
	'HANDOFF',
])

const supportReviewReasonSchema = z.enum([
	'NONE',
	'HUMAN_REQUESTED',
	'INVESTIGATION_REQUIRED',
])

const supportDecisionSchema = z.object({
	action: supportActionSchema,
	reply: z.string().trim().min(1),
	reason: supportReviewReasonSchema,
}).refine(({ action, reason }) => {
	if (action === 'HANDOFF') {
		return reason !== 'NONE'
	}

	return reason === 'NONE'
}, {
	message: 'Use a review reason for HANDOFF and NONE for other actions',
	path: ['reason'],
})

const requestSupportDecision = async (instructions: string, input: string) => {
	const result = await requestGeminiJson(`${commonSupportInstructions}\n\n${instructions}`, input, {
		type: 'object',
		properties: {
			action: { type: 'string', enum: supportActionSchema.options },
			reply: { type: 'string' },
			reason: { type: 'string', enum: supportReviewReasonSchema.options },
		},
		required: ['action', 'reply', 'reason'],
	})

	return supportDecisionSchema.parse(result)
}

export const decideDeliveryReply = (history: readonly SupportConversationMessage[], order: DeliveryOrder) => {
	return requestSupportDecision(deliveryDecisionInstructions, formatDeliveryInput(history, order))
}

export const decideExchangeReply = (
	history: readonly SupportConversationMessage[],
	orderNumber: string,
	eligibility: ReturnType<typeof getExchangeEligibility>,
) => {
	return requestSupportDecision(exchangeDecisionInstructions, JSON.stringify({
		history: history.map(({ role, message }) => ({ role, message })),
		orderNumber,
		eligibility,
	}))
}

type ProductIssueCategory = Extract<TriageCategory, 'DAMAGED_PRODUCT' | 'PRODUCT_NOT_AS_DESCRIBED'>

export const decideProductIssueReply = (
	history: readonly SupportConversationMessage[],
	orderNumber: string,
	category: ProductIssueCategory,
) => {
	return requestSupportDecision(productIssueInstructions, JSON.stringify({
		history: history.map(({ role, message }) => ({ role, message })),
		orderNumber,
		category,
	}))
}

export const decideOrderChangeReply = (
	history: readonly SupportConversationMessage[],
	order: Pick<DeliveryOrder, 'number' | 'status'>,
) => {
	return requestSupportDecision(orderChangeInstructions, JSON.stringify({
		history: history.map(({ role, message }) => ({ role, message })),
		order: { number: order.number, status: order.status },
	}))
}

export const decideOtherSupportReply = (history: readonly SupportConversationMessage[]) => {
	return requestSupportDecision(otherSupportInstructions, JSON.stringify({
		history: history.map(({ role, message }) => ({ role, message })),
	}))
}
