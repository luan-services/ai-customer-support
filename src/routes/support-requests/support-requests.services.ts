import type { z } from 'zod'
import {
	type OrderStatus,
	SupportMessageRole,
	SupportReplyStatus,
	SupportRequestStatus,
	TriageCategory,
} from '../../../generated/prisma/enums'
import {
	analyzeSupportMessage,
	decideDeliveryReply,
	decideExchangeReply,
	decideOrderChangeReply,
	decideProductIssueReply,
	GeminiHttpError,
} from '../../lib/gemini'
import { prisma } from '../../lib/prisma'
import { getExchangeEligibility } from './support-requests.exchange-policy'
import type { createSupportRequestSchema } from './support-requests.schemas'
import { departmentByCategory } from './support-requests.triage'

type SupportReplyToSave = {
	reply: string
	replyStatus: SupportReplyStatus
	reviewReason: string | null
}

const maxAutomaticDeliveryReplies = 4
const orderStatusDescriptions: Record<OrderStatus, string> = {
	PROCESSING: 'em preparação',
	IN_TRANSIT: 'em trânsito',
	DELIVERED: 'como entregue',
}
const isProductIssue = (category: TriageCategory | null) => {
	return category === TriageCategory.DAMAGED_PRODUCT || category === TriageCategory.PRODUCT_NOT_AS_DESCRIBED
}

const supportsAutomaticReply = (category: TriageCategory | null) => {
	return category === TriageCategory.DELIVERY
		|| category === TriageCategory.EXCHANGE_OR_RETURN
		|| category === TriageCategory.BILLING
		|| category === TriageCategory.ORDER_CHANGE_OR_CANCELLATION
		|| isProductIssue(category)
}

const turnLimitReply: SupportReplyToSave = {
	reply: 'Sinalizei sua solicitação para revisão humana para que o atendimento possa continuar.',
	replyStatus: SupportReplyStatus.NEEDS_REVIEW,
	reviewReason: 'TURN_LIMIT_REACHED',
}

const analyzeAndUpdateSupportRequest = async (id: string, message: string) => {
	const where = { id }
	let analysis: Awaited<ReturnType<typeof analyzeSupportMessage>>

	try {
		analysis = await analyzeSupportMessage(message)
	} catch {
		console.error('Support request analysis failed', id)

		return prisma.supportRequest.update({
			where,
			data: { status: SupportRequestStatus.FAILED },
		})
	}

	return prisma.supportRequest.update({
		where,
		data: {
			status: SupportRequestStatus.ANALYZED,
			category: analysis.category,
			summary: analysis.summary,
			department: departmentByCategory[analysis.category],
		},
	})
}

export const createSupportRequest = async ({ userId, orderId, message }: z.infer<typeof createSupportRequestSchema>) => {
	const order = await prisma.order.findUnique({
		where: { id: orderId, userId },
		select: { id: true },
	})

	if (!order) {
		return null
	}

	// Guarda a primeira fala antes da triagem para preservá-la se o Gemini falhar.
	const supportRequest = await prisma.supportRequest.create({
		data: {
			message,
			orderId: order.id,
			messages: { create: { role: SupportMessageRole.CUSTOMER, message } },
		},
	})

	return analyzeAndDraftSupportRequest(supportRequest.id, supportRequest.message)
}

const analyzeAndDraftSupportRequest = async (id: string, message: string) => {
	const analyzedRequest = await analyzeAndUpdateSupportRequest(id, message)

	if (!supportsAutomaticReply(analyzedRequest.category)) {
		return analyzedRequest
	}

	const draftResult = await draftSupportRequestReply(analyzedRequest.id)
	if (draftResult.kind === 'saved' || draftResult.kind === 'alreadyInReview') {
		return draftResult.supportRequest
	}

	if (draftResult.kind === 'replyUnavailable' || draftResult.kind === 'generationFailed') {
		return {
			...analyzedRequest,
			replyError: draftResult.kind === 'replyUnavailable' ? 'REPLY_UNAVAILABLE' : 'GENERATION_FAILED',
		}
	}

	return analyzedRequest
}

export const listSupportRequests = (replyStatus?: SupportReplyStatus) => {
	return prisma.supportRequest.findMany({
		where: replyStatus === undefined ? {} : { replyStatus },
		orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
	})
}

export const getSupportRequestById = (id: string) => {
	return prisma.supportRequest.findUnique({
		where: { id },
		include: { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
	})
}

export const createSupportMessage = async (supportRequestId: string, message: string) => {
	const supportRequest = await prisma.supportRequest.findUnique({
		where: { id: supportRequestId },
		select: { id: true },
	})

	if (!supportRequest) {
		return null
	}

	const customerMessage = await prisma.supportMessage.create({
		data: { supportRequestId, role: SupportMessageRole.CUSTOMER, message },
	})

	const result = await draftSupportRequestReply(supportRequestId, customerMessage.id)

	if (result.kind === 'replyUnavailable' || result.kind === 'generationFailed') {
		return {
			message: customerMessage,
			reply: null,
			replyStatus: null,
			replyError: result.kind === 'replyUnavailable' ? 'REPLY_UNAVAILABLE' : 'GENERATION_FAILED',
		}
	}

	return {
		message: customerMessage,
		reply: result.kind === 'saved' ? result.assistantMessage : null,
		replyStatus: result.kind === 'saved' || result.kind === 'alreadyInReview' ? result.replyStatus : null,
	}
}

export const draftSupportRequestReply = async (id: string, customerMessageId?: string) => {
	const supportRequest = await prisma.supportRequest.findUnique({
		where: { id },
		include: {
			messages: {
				orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
				select: { id: true, role: true, message: true },
			},
			order: { select: { number: true, status: true, estimatedDelivery: true, deliveredAt: true } },
		},
	})

	if (!supportRequest) {
		return { kind: 'notFound' } as const
	}

	const { message, status, category, order, messages } = supportRequest
	const canDraftReply = status === SupportRequestStatus.ANALYZED && supportsAutomaticReply(category)
	if (!canDraftReply) {
		return { kind: 'ineligible' } as const
	}

	if (supportRequest.replyStatus === SupportReplyStatus.NEEDS_REVIEW) {
		const { messages, order, ...saved } = supportRequest
		const { reply, replyStatus, reviewReason } = saved
		return { kind: 'alreadyInReview', supportRequest: saved, reply, replyStatus, reviewReason } as const
	}

	if (category === TriageCategory.BILLING) {
		return saveAssistantReply(id, {
			reply: 'Sinalizei sua solicitação para revisão do Financeiro.',
			replyStatus: SupportReplyStatus.NEEDS_REVIEW,
			reviewReason: 'BILLING_REVIEW_REQUIRED',
		})
	}

	if (!order) {
		return { kind: 'ineligible' } as const
	}

	const automaticReplyCount = messages.filter(({ role }) => role === SupportMessageRole.ASSISTANT).length
	if (category === TriageCategory.DELIVERY && automaticReplyCount >= maxAutomaticDeliveryReplies) {
		return saveAssistantReply(id, turnLimitReply)
	}

	// Responde ao turno que disparou a chamada, mesmo se já houver uma fala mais recente.
	const customerMessageIndex = messages.findIndex(({ id }) => id === customerMessageId)
	const messagesForReply = customerMessageIndex < 0 ? messages : messages.slice(0, customerMessageIndex + 1)
	const [firstMessage] = messagesForReply
	const historyIncludesOpeningMessage = firstMessage?.role === SupportMessageRole.CUSTOMER
		&& firstMessage.message === message

	// Solicitações antigas podem ter a primeira fala apenas no campo message.
	const history = historyIncludesOpeningMessage
		? messagesForReply
		: [{ role: SupportMessageRole.CUSTOMER, message }, ...messagesForReply]

	let decision: Awaited<ReturnType<typeof decideDeliveryReply>>
	try {
		if (category === TriageCategory.EXCHANGE_OR_RETURN) {
			decision = await decideExchangeReply(history, order.number, getExchangeEligibility(order.deliveredAt))
		} else if (isProductIssue(category)) {
			decision = await decideProductIssueReply(history, order.number, category)
		} else if (category === TriageCategory.ORDER_CHANGE_OR_CANCELLATION) {
			decision = await decideOrderChangeReply(history, order)
		} else {
			decision = await decideDeliveryReply(history, order)
		}
	} catch (error) {
		const upstreamStatus = error instanceof GeminiHttpError ? error.status : undefined
		console.error('Support reply generation failed', {
			supportRequestId: id,
			errorType: error instanceof Error ? error.name : 'unknown',
			upstreamStatus,
		})

		if (upstreamStatus === 503) {
			return { kind: 'replyUnavailable' } as const
		}

		return { kind: 'generationFailed', error } as const
	}

	const needsReview = decision.action === 'HANDOFF'
	const reviewReply = category === TriageCategory.ORDER_CHANGE_OR_CANCELLATION
		? `O pedido ${order.number} consta ${orderStatusDescriptions[order.status]}. Sinalizei sua solicitação para revisão humana.`
		: 'Sinalizei sua solicitação para revisão humana.'
	return saveAssistantReply(id, {
		reply: needsReview ? reviewReply : decision.reply,
		replyStatus: needsReview ? SupportReplyStatus.NEEDS_REVIEW : SupportReplyStatus.DRAFTED,
		reviewReason: needsReview ? decision.reason : null,
	})
}

const saveAssistantReply = (supportRequestId: string, replyData: SupportReplyToSave) => {
	// O status e a fala do assistente precisam ser gravados juntos.
	return prisma.$transaction(async (tx) => {
		// Outra resposta pode ter encaminhado o caso enquanto o Gemini respondia.
		let [saved] = await tx.supportRequest.updateManyAndReturn({
			where: {
				id: supportRequestId,
				OR: [{ replyStatus: null }, { replyStatus: SupportReplyStatus.DRAFTED }],
			},
			data: replyData,
		})

		if (!saved) {
			const existing = await tx.supportRequest.findUnique({ where: { id: supportRequestId } })
			if (!existing) {
				return { kind: 'notFound' } as const
			}
			const { reply, replyStatus, reviewReason } = existing
			return { kind: 'alreadyInReview', supportRequest: existing, reply, replyStatus, reviewReason } as const
		}

		let finalReplyData = replyData
		if (saved.category === TriageCategory.DELIVERY && replyData.replyStatus === SupportReplyStatus.DRAFTED) {
			// Reconfere o limite com a solicitação bloqueada pela atualização acima.
			const automaticReplyCount = await tx.supportMessage.count({
				where: { supportRequestId, role: SupportMessageRole.ASSISTANT },
			})
			if (automaticReplyCount >= maxAutomaticDeliveryReplies) {
				finalReplyData = turnLimitReply
				saved = await tx.supportRequest.update({ where: { id: supportRequestId }, data: finalReplyData })
			}
		}

		const assistantMessage = await tx.supportMessage.create({
			data: { supportRequestId, role: SupportMessageRole.ASSISTANT, message: finalReplyData.reply },
		})

		return { kind: 'saved', supportRequest: saved, assistantMessage, ...finalReplyData } as const
	})
}

export const retrySupportRequest = async (id: string) => {
	const [requestToRetry] = await prisma.supportRequest.updateManyAndReturn({
		where: { id, status: SupportRequestStatus.FAILED },
		data: { status: SupportRequestStatus.PENDING },
		select: { id: true, message: true },
	})

	if (!requestToRetry) {
		const existing = await prisma.supportRequest.findUnique({
			where: { id },
			select: { id: true },
		})

		return { kind: existing ? 'conflict' : 'notFound' };
	}

	const supportRequest = await analyzeAndDraftSupportRequest(requestToRetry.id, requestToRetry.message)

	return { kind: 'updated', supportRequest };
}
