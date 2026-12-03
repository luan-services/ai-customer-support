import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { app } from '../../src/index'
import { prisma } from '../../src/lib/prisma'
import fixture from '../fixtures/triage-cases.json'

const originalApiKey = process.env.GEMINI_API_KEY
const createdRequestSchema = z.object({ id: z.uuid() })
const userId = crypto.randomUUID()
const otherUserId = crypto.randomUUID()
const orderId = crypto.randomUUID()

beforeAll(async () => {
	await prisma.$transaction([
		prisma.user.create({
			data: {
				id: userId,
				name: 'Integration test customer',
				orders: { create: { id: orderId, number: `TEST-${orderId}` } },
			},
		}),
		prisma.user.create({ data: { id: otherUserId, name: 'Other integration test customer' } }),
	])
	process.env.GEMINI_API_KEY = 'integration-test-key'
})

afterAll(async () => {
	if (originalApiKey === undefined) {
		delete process.env.GEMINI_API_KEY
	} else {
		process.env.GEMINI_API_KEY = originalApiKey
	}

	try {
		await prisma.$transaction([
			prisma.supportRequest.deleteMany({ where: { orderId } }),
			prisma.order.deleteMany({ where: { id: orderId, userId } }),
			prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } }),
		])
	} finally {
		await prisma.$disconnect()
	}
})

test('rejects an order belonging to another user before saving or analyzing the message', async () => {
	const geminiFetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected Gemini request'))
	const message = 'Quero saber onde está meu pedido.'

	try {
		const response = await app.request('/support-requests', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ userId: otherUserId, orderId, message }),
		})

		expect(response.status).toBe(404)
		expect(geminiFetch).toHaveBeenCalledTimes(0)
		expect(await prisma.supportRequest.count({ where: { orderId, message } })).toBe(0)
	} finally {
		geminiFetch.mockRestore()
	}
})

test('queues delivery for human review after four automatic replies', async () => {
	const message = 'Onde está meu pedido?'
	const reply = 'Seu pedido está em preparação.'
	const supportRequest = await prisma.supportRequest.create({
		data: {
			orderId,
			message,
			status: 'ANALYZED',
			category: 'DELIVERY',
			reply,
			replyStatus: 'DRAFTED',
			messages: { create: [
				{ role: 'CUSTOMER', message },
				...Array.from({ length: 3 }, () => ({ role: 'ASSISTANT' as const, message: reply })),
			] },
		},
	})
	const geminiFetch = spyOn(globalThis, 'fetch')
		.mockRejectedValue(new Error('Unexpected Gemini request'))
		.mockResolvedValueOnce(Response.json({
			candidates: [{
				finishReason: 'STOP',
				content: { parts: [{ text: JSON.stringify({ action: 'REPLY', reason: 'NONE', reply }) }] },
			}],
		}))
	const sendMessage = (message: string) => app.request(`/support-requests/${supportRequest.id}/messages`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ message }),
	})

	try {
		const fourthReply = await sendMessage('Tem alguma atualização?')
		expect(fourthReply.status).toBe(201)
		expect(await fourthReply.json()).toMatchObject({ replyStatus: 'DRAFTED', reply: { message: reply } })

		const nextMessage = 'Ainda preciso de ajuda com a entrega.'
		const handoff = await sendMessage(nextMessage)
		expect(handoff.status).toBe(201)
		expect(await handoff.json()).toMatchObject({
			message: { message: nextMessage },
			replyStatus: 'NEEDS_REVIEW',
			reply: { role: 'ASSISTANT', message: expect.stringContaining('revisão humana') },
		})
		expect(await prisma.supportRequest.findUnique({ where: { id: supportRequest.id } })).toMatchObject({
			replyStatus: 'NEEDS_REVIEW',
			reviewReason: 'TURN_LIMIT_REACHED',
		})
		expect(geminiFetch).toHaveBeenCalledTimes(1)
	} finally {
		geminiFetch.mockRestore()
	}
})

const cases = fixture.groups.flatMap(({ expectedCategory, expectedDepartment, cases }) =>
	cases.map((entry) => ({ ...entry, expectedCategory, expectedDepartment })),
)

const geminiTextResponse = (data: Record<string, string>) => Response.json({
	candidates: [{
		finishReason: 'STOP',
		content: { parts: [{ text: JSON.stringify(data) }] },
	}],
})

test('asks for the missing product damage detail', async () => {
	const reply = 'Qual parte da peça chegou danificada?'
	const geminiFetch = spyOn(globalThis, 'fetch')
		.mockRejectedValue(new Error('Unexpected Gemini request'))
		.mockResolvedValueOnce(geminiTextResponse({ category: 'DAMAGED_PRODUCT', summary: 'A peça chegou danificada.' }))
		.mockResolvedValueOnce(geminiTextResponse({ action: 'ASK_FOR_INFO', reason: 'NONE', reply }))

	try {
		const response = await app.request('/support-requests', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ userId, orderId, message: 'Minha peça chegou danificada.' }),
		})
		expect(response.status).toBe(201)
		expect(await response.json()).toMatchObject({ replyStatus: 'DRAFTED', reply, reviewReason: null })
		expect(geminiFetch).toHaveBeenCalledTimes(2)
	} finally {
		geminiFetch.mockRestore()
	}
})

test('asks for context before routing an unsupported request for review', async () => {
	const reply = 'Como posso ajudar?'
	const geminiFetch = spyOn(globalThis, 'fetch')
		.mockRejectedValue(new Error('Unexpected Gemini request'))
		.mockResolvedValueOnce(geminiTextResponse({ category: 'OTHER', summary: 'Cliente pede ajuda.' }))
		.mockResolvedValueOnce(geminiTextResponse({ action: 'ASK_FOR_INFO', reason: 'NONE', reply }))
		.mockResolvedValueOnce(geminiTextResponse({ action: 'HANDOFF', reason: 'INVESTIGATION_REQUIRED', reply: 'A pergunta precisa de avaliação.' }))

	try {
		const created = await app.request('/support-requests', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ userId, orderId, message: 'Preciso de ajuda.' }),
		})
		expect(created.status).toBe(201)
		const createdBody: unknown = await created.json()
		const { id } = createdRequestSchema.parse(createdBody)
		expect(createdBody).toMatchObject({ replyStatus: 'DRAFTED', reply })

		const followUp = await app.request(`/support-requests/${id}/messages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ message: 'Vocês têm loja física em Campinas?' }),
		})
		expect(followUp.status).toBe(201)
		expect(await followUp.json()).toMatchObject({ replyStatus: 'NEEDS_REVIEW' })
		expect(await prisma.supportRequest.findUnique({ where: { id } })).toMatchObject({
			category: 'OTHER',
			reviewReason: 'INVESTIGATION_REQUIRED',
		})
		expect(geminiFetch).toHaveBeenCalledTimes(3)
	} finally {
		geminiFetch.mockRestore()
	}
})

for (const entry of cases) {
	test(entry.id, async () => {
		const analysis = { category: entry.expectedCategory, summary: entry.expectedSummary }
		const geminiResponse = geminiTextResponse(analysis)
		const geminiFetch = spyOn(globalThis, 'fetch')
			.mockRejectedValue(new Error('Unexpected fetch during integration test'))
		const shouldRetry = entry.id === 'damaged-product-1'
		const isExchange = entry.expectedCategory === 'EXCHANGE_OR_RETURN'
		const isBilling = entry.expectedCategory === 'BILLING'
		const isOrderChange = entry.expectedCategory === 'ORDER_CHANGE_OR_CANCELLATION'
		const isOther = entry.expectedCategory === 'OTHER'
		const isCompliment = entry.id === 'other-6'
		const isProductIssue = entry.expectedCategory === 'DAMAGED_PRODUCT'
			|| entry.expectedCategory === 'PRODUCT_NOT_AS_DESCRIBED'
		const needsInvestigation = isProductIssue || isOrderChange || (isOther && !isCompliment)
		const hasAutomaticReply = !isBilling
		const hasSavedReply = isBilling || hasAutomaticReply
		const replyUnavailable = entry.id === 'delivery-1'
		const recoversFrom503 = entry.id === 'delivery-2'
		let reply = isExchange
			? 'Ainda não consigo confirmar o prazo de troca para este pedido.'
			: 'Seu pedido está em preparação.'
		if (isProductIssue) {
			reply = 'Sinalizei sua solicitação para revisão humana.'
		}
		if (isBilling) {
			reply = 'Sinalizei sua solicitação para revisão do Financeiro.'
		}
		if (isOrderChange) {
			reply = `O pedido TEST-${orderId} consta em preparação. Sinalizei sua solicitação para revisão humana.`
		}
		if (isOther) {
			reply = isCompliment
				? 'Que bom que você gostou da embalagem!'
				: 'Sinalizei sua solicitação para revisão humana.'
		}
		if (shouldRetry || recoversFrom503) {
			geminiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
		}
		if (shouldRetry) {
			geminiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
		}
		geminiFetch.mockResolvedValueOnce(geminiResponse)
		if (hasAutomaticReply) {
			if (replyUnavailable || recoversFrom503) {
				geminiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
			}
			geminiFetch.mockResolvedValueOnce(replyUnavailable
				? new Response(null, { status: 503 })
				: geminiTextResponse(needsInvestigation
					? { action: 'HANDOFF', reason: 'INVESTIGATION_REQUIRED', reply: 'O caso precisa de avaliação.' }
					: { action: 'REPLY', reason: 'NONE', reply }))
		}

		try {
			const created = await app.request('/support-requests', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ userId, orderId, message: entry.message }),
			})
			expect(created.status).toBe(201)
			const createdBody: unknown = await created.json()
			const requestId = createdRequestSchema.parse(createdBody).id

			let result: unknown = createdBody
			if (shouldRetry) {
				expect(await prisma.supportRequest.findUnique({ where: { id: requestId } })).toMatchObject({
					message: entry.message,
					status: 'FAILED',
				})
				const retried = await app.request(`/support-requests/${requestId}/retry`, { method: 'POST' })
				expect(retried.status).toBe(200)
				result = await retried.json()
			}

			const expected = {
				id: requestId,
				orderId,
				message: entry.message,
				status: 'ANALYZED',
				department: entry.expectedDepartment,
				reply: hasSavedReply && !replyUnavailable ? reply : null,
				replyStatus: hasSavedReply && !replyUnavailable
				? (needsInvestigation || isBilling ? 'NEEDS_REVIEW' : 'DRAFTED')
					: null,
			reviewReason: isBilling ? 'BILLING_REVIEW_REQUIRED' : (needsInvestigation ? 'INVESTIGATION_REQUIRED' : null),
				...analysis,
			}
			expect(result).toMatchObject(expected)
			expect(await prisma.supportRequest.findUnique({ where: { id: requestId } })).toMatchObject(expected)
			if (replyUnavailable) {
				expect(createdBody).toMatchObject({ replyError: 'REPLY_UNAVAILABLE' })
			}
			if (hasSavedReply && !replyUnavailable) {
				const messages = await prisma.supportMessage.findMany({ where: { supportRequestId: requestId } })
				expect(messages).toHaveLength(2)
				expect(messages.map(({ role, message }) => ({ role, message })))
					.toContainEqual({ role: 'ASSISTANT', message: reply })
			}
			if (isExchange) {
				const exchangeRequestBody = geminiFetch.mock.calls[1]?.[1]?.body
				expect(String(exchangeRequestBody)).toContain('\\"eligibility\\":\\"UNCONFIRMED\\"')
			}
			if (isProductIssue) {
				const productIssueRequestBody = geminiFetch.mock.calls[shouldRetry ? 3 : 1]?.[1]?.body
				expect(String(productIssueRequestBody)).toContain(`\\"category\\":\\"${entry.expectedCategory}\\"`)
			}
			if (isOrderChange) {
				const orderChangeRequestBody = geminiFetch.mock.calls[1]?.[1]?.body
				expect(String(orderChangeRequestBody)).toContain('\\"status\\":\\"PROCESSING\\"')
				expect(await prisma.order.findUnique({ where: { id: orderId } })).toMatchObject({ status: 'PROCESSING' })
			}
			if (entry.id === 'billing-1') {
				const followUp = await app.request(`/support-requests/${requestId}/messages`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ message: 'Ainda estou aguardando.' }),
				})
				expect(followUp.status).toBe(201)
				expect(await followUp.json()).toMatchObject({ replyStatus: 'NEEDS_REVIEW', reply: null })
			}
			const expectedCalls = 1 + Number(hasAutomaticReply) + 2 * Number(shouldRetry)
				+ Number(replyUnavailable) + 2 * Number(recoversFrom503)
			expect(geminiFetch).toHaveBeenCalledTimes(expectedCalls)
		} finally {
			geminiFetch.mockRestore()
		}
	})
}
