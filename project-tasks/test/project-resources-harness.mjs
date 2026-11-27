export const RESOURCE_FALSE = { processTreeMemoryLimit: false, sessionMemoryLimit: false, sessionEnv: false }
export const RESOURCE_TRUE = { processTreeMemoryLimit: true, sessionMemoryLimit: true, sessionEnv: true }
export const RESOURCE_KIND = 'project-tasks/no-resource-guard'
export function registerResource(h, id, callback) {
    return h.registry.register({ id, handles: selection => selection.provider === id,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            usage: () => null, newConversation: () => ({ scheduled: false, reason: 'development_fake' }) },
        optional: callback === undefined ? {} : { resourceGuard: callback } })
}
export const resourceReports = h => h.reports.filter(item => item.kind === RESOURCE_KIND)
