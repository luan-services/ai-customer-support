import { OrderStatus } from '../generated/prisma/enums'
import { prisma } from '../src/lib/prisma'

const users = [
	{ id: '7fb43c27-bb18-457a-a0a9-518383e96b28', name: 'Marina Alves', avatar: '/avatars/marina.webp' },
	{ id: 'dc10acb0-401c-4468-8ea0-af5522b630f9', name: 'Rafael Costa', avatar: '/avatars/rafael.webp' },
] as const

const [marina, rafael] = users
const deliveredOrder = {
	number: 'PED-1002',
	image: '/orders/jeans.webp',
	userId: marina.id,
	status: OrderStatus.DELIVERED,
	deliveredAt: new Date('2026-11-26'),
}

const orders = [
	{
		number: 'PED-1001',
		image: '/orders/camiseta.webp',
		userId: marina.id,
		status: OrderStatus.IN_TRANSIT,
		estimatedDelivery: new Date('2026-11-30'),
	},
	deliveredOrder,
	{
		number: 'PED-1003',
		image: '/orders/moletom.webp',
		userId: rafael.id,
		status: OrderStatus.PROCESSING,
	},
	{
		number: 'PED-1004',
		image: '/orders/jaqueta.webp',
		userId: rafael.id,
		status: OrderStatus.IN_TRANSIT,
		estimatedDelivery: new Date('2026-12-02'),
	},
	{
		id: 'cb87721f-db0e-4ec9-a567-d9380ce96597',
		number: 'PED-TESTE-FORA-PRAZO',
		image: '/orders/vestido.webp',
		userId: marina.id,
		status: OrderStatus.DELIVERED,
		deliveredAt: new Date('2026-11-19'),
	},
]

try {
	await prisma.$transaction([
		...users.map((user) => prisma.user.upsert({
			where: { id: user.id },
			create: user,
			update: { avatar: user.avatar },
		})),
		...orders.map((order) => prisma.order.upsert({
			where: { number: order.number },
			create: order,
			update: { image: order.image },
		})),
		prisma.order.updateMany({
			where: {
				number: deliveredOrder.number,
				userId: deliveredOrder.userId,
				status: deliveredOrder.status,
				deliveredAt: null,
			},
			data: { deliveredAt: deliveredOrder.deliveredAt },
		}),
	])
	console.log('Seed concluído. Usuários fictícios:')
	console.table(users)
} finally {
	await prisma.$disconnect()
}
