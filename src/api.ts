import express from 'express'
import cors from 'cors'
import morgan from 'morgan'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { timingSafeEqual } from 'crypto'

export const app = express()

// Behind Railway's proxy: trust the first hop so rate-limit and logs see the real client IP
app.set('trust proxy', 1)

// Security headers
app.use(helmet())

// Skip rate limiting under test so the supertest suite isn't throttled
const skipRateLimit = () => process.env.NODE_ENV === 'test'

// Global limiter - generous ceiling to blunt abuse without affecting normal use
const globalLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 150,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: skipRateLimit
})
app.use(globalLimiter)

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin || allowedOrigins.length === 0) {
                return callback(null, true)
            }
            return callback(null, allowedOrigins.includes(origin))
        }
    })
)

const sanitizeUrl = (url: string) => url.replace(/(\/balances\/)([^/]+)/gi, '$1[REDACTED]')

const sanitizeHeaders = (headers: express.Request['headers']) => {
    const sanitized = { ...headers }

    if (sanitized.authorization) {
        sanitized.authorization = '[REDACTED]'
    }
    if (sanitized['x-api-key']) {
        sanitized['x-api-key'] = '[REDACTED]'
    }
    if (sanitized['x-origin-auth']) {
        sanitized['x-origin-auth'] = '[REDACTED]'
    }

    return sanitized
}

app.use(
    morgan((tokens, req, res) => {
        const method = tokens.method(req, res)
        const url = tokens.url(req, res) || ''
        const status = tokens.status(req, res)
        const contentLength = tokens.res(req, res, 'content-length')
        const responseTime = tokens['response-time'](req, res)
        return `[${method}] ${sanitizeUrl(url)} => ${status} | ${contentLength} | ${responseTime} ms`
    })
)

// Origin lock: Cloudflare adds x-origin-auth via a Transform Rule, so requests hitting Railway
// directly (bypassing the WAF) lack it. Off when ORIGIN_SECRET is unset (local dev / tests).
const ORIGIN_SECRET = process.env.ORIGIN_SECRET
if (ORIGIN_SECRET) {
    const expected = Buffer.from(ORIGIN_SECRET)
    app.use((req, res, next) => {
        // Healthcheck stays open so Railway's internal probe still passes
        if (req.path === '/') return next()
        const received = Buffer.from(req.header('x-origin-auth') || '')
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
            res.status(403).json({ error: 'Forbidden', message: 'Access denied' })
            return
        }
        next()
    })
} else if (process.env.NODE_ENV === 'production') {
    console.warn('ORIGIN_SECRET not set: requests bypassing Cloudflare are allowed')
}

app.use(express.json())

// Healthcheck endpoint
app.get('/', (req, res) => res.status(200).send({ status: 'ok', message: 'Hello world' }))

// import routes
import route from './routes/index'

// Version the api
app.use('/api/v1', route)

// Error handling middleware (must be last)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('Error:', {
        error: err,
        method: req.method,
        url: sanitizeUrl(req.originalUrl || req.url),
        headers: sanitizeHeaders(req.headers)
    })

    // Don't leak error details in production
    const isDevelopment = process.env.NODE_ENV !== 'production'

    const status = err.status || 500

    res.status(status).json({
        error: status >= 500 ? 'Internal Server Error' : err.name || 'Request Error',
        message: isDevelopment ? err.message : 'An error occurred processing your request',
        ...(isDevelopment && err.data && { data: err.data }),
        ...(isDevelopment && { stack: err.stack })
    })
})
