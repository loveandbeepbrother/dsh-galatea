import { createUserMessage } from '../harness.mjs'

/** 照上游 prompt 的样子做一条 `user` 消息。 */
function promptMessage(text, source = {}) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', ...source } })
}

/** 模拟 Web 本人输入。 */
function ownerPromptMessage(text, source = {}) {
    return promptMessage(text, { principal: { kind: 'owner' }, ...source })
}

export { promptMessage, ownerPromptMessage }
