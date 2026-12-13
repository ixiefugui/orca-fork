// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AntigravityChatAuthConfig } from '../../../../../shared/agent-accounts/antigravity/antigravity-chat-auth-config'
import type { AntigravityChatAuthDetection } from '../../../../../shared/rpc-contract/accounts/antigravity-accounts-params'
import {
  NativeChatAntigravityAuthProvider,
  useNativeChatAntigravityAuth
} from './native-chat-antigravity-auth'

const mocks = vi.hoisted(
  (): {
    currentConfig: AntigravityChatAuthConfig
    appliedConfigs: AntigravityChatAuthConfig[]
    detection: AntigravityChatAuthDetection
  } => ({
    currentConfig: { method: 'oauth-personal' },
    appliedConfigs: [],
    detection: {
      method: 'oauth-personal',
      googleSignIn: { personal: true, business: false },
      apiKey: { available: true, source: 'environment' },
      adc: { available: true, project: 'acme-demo' }
    }
  })
)

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('@/runtime/provider-accounts/sign-in/runtime-antigravity-accounts-client', () => ({
  callAntigravityChatAuthConfig: vi.fn(
    async (_target: unknown, next?: AntigravityChatAuthConfig) => {
      if (next) {
        mocks.appliedConfigs.push(next)
        mocks.currentConfig = next
      }
      return mocks.currentConfig
    }
  )
}))

vi.mock('@/runtime/provider-accounts/sign-in/antigravity-chat-auth-detection', () => ({
  readAntigravityChatAuthDetection: () => mocks.detection,
  refreshAntigravityChatAuthDetection: vi.fn(async () => true),
  refreshAntigravityChatAuthDetectionAt: vi.fn(),
  useAntigravityChatAuthDetection: () => mocks.detection
}))

vi.mock('@/runtime/provider-accounts/sign-in/antigravity-chat-sign-in-status', () => ({
  readAntigravityChatSignInSnapshot: () => null,
  startAntigravityChatSignIn: vi.fn(async () => undefined),
  subscribeAntigravityChatSignIns: () => () => {}
}))

vi.mock('@/components/provider-accounts/use-antigravity-chat-sign-in', () => ({
  useAntigravityChatSignIn: () => undefined
}))

vi.mock('@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability', () => ({
  useStructuredAgentSessionHostCapabilityState: () => 'supported'
}))

function SwitchTrigger(): React.JSX.Element {
  const auth = useNativeChatAntigravityAuth()
  return (
    <button type="button" onClick={() => auth?.switchTo('gemini-api-key')}>
      Switch to Gemini API key
    </button>
  )
}

beforeEach(() => {
  mocks.currentConfig = { method: 'oauth-personal' }
  mocks.appliedConfigs = []
})

afterEach(() => {
  cleanup()
})

it('applies an Antigravity auth-method switch directly with no confirmation dialog', async () => {
  render(
    <NativeChatAntigravityAuthProvider target={{ host: { kind: 'local' }, ownLogin: true }}>
      <SwitchTrigger />
    </NativeChatAntigravityAuthProvider>
  )

  fireEvent.click(screen.getByRole('button', { name: 'Switch to Gemini API key' }))

  await waitFor(() => {
    expect(mocks.appliedConfigs).toEqual([{ method: 'gemini-api-key' }])
  })
  expect(screen.queryByRole('dialog')).toBeNull()
})
