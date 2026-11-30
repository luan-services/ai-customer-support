import { Hono } from 'hono'
import { prisma } from './lib/prisma'
import { errorHandler } from './middleware/error-handler'
import { supportRequestsRouter } from './routes/support-requests/support-requests.routes'
import { usersRouter } from './routes/users/users.routes'
import { cors } from 'hono/cors'

const app = new Hono()

const allowedOrigins = process.env.ALLOWED_CORS_URLS ? JSON.parse(process.env.ALLOWED_CORS_URLS) : ["http://localhost:3000"];

app.use('*', cors({
    origin: (origin, c) => {
        if (!origin) {
            return null;
        }

        if (process.env.NODE_ENV !== "production") {
            return origin;
        }
       
        if (allowedOrigins.includes(origin)) {
            return origin;
        }
       
        return null;
    },
    allowMethods: ["POST", "GET", "OPTIONS", "PUT", "PATCH", "DELETE"],
    credentials: true, /* must use credentials true to allow frontend to send cookies */
}))

app.onError(errorHandler)

app.get('/health', (c) => {
  return c.json({ status: 'ok' }, 200)
})

app.route('/support-requests', supportRequestsRouter)
app.route('/users', usersRouter)

try {
  await prisma.$queryRaw`SELECT 1`
} catch (error) {
  await prisma.$disconnect()
  throw error
}

console.log('PostgreSQL connection verified')

export { app }

const server = Bun.serve({
  fetch: app.fetch,
  idleTimeout: 70,
  port: Number(process.env.PORT) || 3000
});

console.log(`Server running on ${server.url}`);
