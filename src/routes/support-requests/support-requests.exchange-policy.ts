const exchangeWindowDays = 7
const millisecondsPerDay = 86_400_000

const saoPauloDate = new Intl.DateTimeFormat('en', {
	timeZone: 'America/Sao_Paulo',
	year: 'numeric',
	month: 'numeric',
	day: 'numeric',
})

export const getExchangeEligibility = (deliveredAt: Date | null, now = new Date()) => {
	if (!deliveredAt || !Number.isFinite(deliveredAt.getTime())) {
		return 'UNCONFIRMED'
	}

	const { year, month, day } = Object.fromEntries(
		saoPauloDate.formatToParts(now).map(({ type, value }) => [type, value]),
	)
	const today = Date.UTC(Number(year), Number(month) - 1, Number(day))

	// O Prisma representa a data do PostgreSQL (@db.Date) à meia-noite UTC.
	const deliveryDay = Date.UTC(deliveredAt.getUTCFullYear(), deliveredAt.getUTCMonth(), deliveredAt.getUTCDate())
	const daysSinceDelivery = (today - deliveryDay) / millisecondsPerDay

	if (daysSinceDelivery < 0) {
		return 'UNCONFIRMED'
	}

	return daysSinceDelivery <= exchangeWindowDays ? 'WITHIN_WINDOW' : 'OUTSIDE_WINDOW'
}
