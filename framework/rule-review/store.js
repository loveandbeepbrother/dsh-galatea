import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { openStorageDomain, sqliteDomainPath } from '../core/open-storage-domain.js'

export const verdictSchema = z.object({
    verdict: z.enum(['pass', 'reject', 'need_info']),
    proposalDigest: z.string(),
    summary: z.string().trim().min(1),
    issues: z.array(z.object({ file: z.string().optional(), reason: z.string().trim().min(1) }).strict()).optional(),
}).strict()

const fileSchema = z.object({
    path: z.string(), contentPath: z.string().nullable(), baseHash: z.string().nullable(), afterHash: z.string(),
    beforeText: z.string(), afterText: z.string(), diff: z.string(), audience: z.string(), stable: z.boolean(),
}).strict()
const roundSchema = z.object({
    round: z.number(), proposalDigest: z.string(), state: z.enum(['passed', 'rejected', 'need_info', 'failed']),
    verdict: verdictSchema.optional(), opinion: z.string(), error: z.string().optional(),
}).strict()
const writerSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('session'), sessionId: z.string(), role: z.string().nullable() }).strict(),
    z.object({ kind: z.literal('external'), name: z.string(), readOnly: z.literal(false) }).strict(),
])

export const domainSpec = defineDomain({
    name: 'galatea_rule_review', version: 1, layout: 'per-record',
    tables: {
        reviews: { valueSchema: z.object({
            reviewId: z.string(), writer: writerSchema, writerSessionId: z.string(), cwd: z.string(),
            reviewerSessionId: z.string(), state: z.enum(['reviewing', 'passed', 'rejected', 'need_info', 'failed', 'applied', 'escalated']),
            round: z.number(), currentDigest: z.string(), approvedDigest: z.string().nullable(),
            files: z.array(fileSchema), changedChars: z.number(), summary: z.string(),
            rounds: z.array(roundSchema),
        }).strict() },
        watermarks: { valueSchema: z.number() },
        candidates: { valueSchema: z.object({ writerSessionId: z.string() }).strict() },
    },
})

export async function openReviewStore(ctx) {
    return openStorageDomain(ctx, domainSpec, sqliteDomainPath(ctx, domainSpec))
}
