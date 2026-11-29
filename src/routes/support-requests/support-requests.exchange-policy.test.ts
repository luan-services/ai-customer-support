import { expect, test } from 'bun:test'
import { getExchangeEligibility } from './support-requests.exchange-policy'

const deliveredAt = new Date('2026-11-26')

test('accepts the delivery day', () => {
	expect(getExchangeEligibility(deliveredAt, new Date('2026-11-26T03:00:00Z'))).toBe('WITHIN_WINDOW')
})

test('includes day seven until midnight in São Paulo', () => {
	expect(getExchangeEligibility(deliveredAt, new Date('2026-12-04T02:59:59Z'))).toBe('WITHIN_WINDOW')
})

test('closes the window at the start of day eight in São Paulo', () => {
	expect(getExchangeEligibility(deliveredAt, new Date('2026-12-04T03:00:00Z'))).toBe('OUTSIDE_WINDOW')
})

test('does not confirm eligibility without a delivery date', () => {
	expect(getExchangeEligibility(null, new Date('2026-11-29T12:00:00Z'))).toBe('UNCONFIRMED')
})

test('does not confirm eligibility for a future delivery date', () => {
	expect(getExchangeEligibility(deliveredAt, new Date('2026-11-26T02:59:59Z'))).toBe('UNCONFIRMED')
})
