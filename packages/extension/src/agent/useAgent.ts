/**
 * React hook for using AgentController
 */
import type {
	AgentActivity,
	AgentStatus,
	ExecuteOptions,
	ExecutionResult,
	HistoricalEvent,
	SupportedLanguage,
} from '@eb-agent/core'
import type { LLMConfig } from '@eb-agent/llms'
import { useCallback, useEffect, useRef, useState } from 'react'

import { MultiPageAgent } from './MultiPageAgent'
import { DEMO_CONFIG, migrateLegacyEndpoint } from './constants'

/** Language preference: undefined means follow system */
export type LanguagePreference = SupportedLanguage | undefined

export interface AdvancedConfig {
	maxSteps?: number
	systemInstruction?: string
	experimentalLlmsTxt?: boolean
	experimentalIncludeAllTabs?: boolean
	disableNamedToolChoice?: boolean
}

export interface ExtConfig extends LLMConfig, AdvancedConfig {
	language?: LanguagePreference
}

/** A question the agent is blocked on, waiting for the user to answer. */
export interface PendingQuestion {
	question: string
	/** Mutually exclusive answers, rendered as buttons. */
	choices?: string[]
	inputType?: 'text' | 'number'
}

export interface UseAgentResult {
	status: AgentStatus
	history: HistoricalEvent[]
	activity: AgentActivity | null
	currentTask: string
	config: ExtConfig | null
	/** Set while the agent is paused on `ask_user`; null otherwise. */
	pendingQuestion: PendingQuestion | null
	/** Resolve the pending question and let the same task continue. */
	answerQuestion: (answer: string) => void
	execute: (task: string, options?: ExecuteOptions) => Promise<ExecutionResult>
	stop: () => void
	configure: (config: ExtConfig) => Promise<void>
}

export function useAgent(): UseAgentResult {
	const agentRef = useRef<MultiPageAgent | null>(null)
	const [status, setStatus] = useState<AgentStatus>('idle')
	const [history, setHistory] = useState<HistoricalEvent[]>([])
	const [activity, setActivity] = useState<AgentActivity | null>(null)
	const [currentTask, setCurrentTask] = useState('')
	const [config, setConfig] = useState<ExtConfig | null>(null)
	const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
	/** Resolver for the question currently on screen. Held outside state so
	 * answering does not depend on a re-render having happened first. */
	const answerRef = useRef<((answer: string) => void) | null>(null)

	useEffect(() => {
		chrome.storage.local.get(['llmConfig', 'language', 'advancedConfig']).then((result) => {
			let llmConfig = (result.llmConfig as LLMConfig) ?? DEMO_CONFIG
			const language = (result.language as SupportedLanguage) || undefined
			const advancedConfig = (result.advancedConfig as AdvancedConfig) ?? {}

			// Auto-migrate legacy testing endpoints
			const migrated = migrateLegacyEndpoint(llmConfig)
			if (migrated !== llmConfig) {
				llmConfig = migrated
				chrome.storage.local.set({ llmConfig: migrated })
			} else if (!result.llmConfig) {
				chrome.storage.local.set({ llmConfig: DEMO_CONFIG })
			}

			setConfig({ ...llmConfig, ...advancedConfig, language })
		})
	}, [])

	useEffect(() => {
		if (!config) return

		const { systemInstruction, ...agentConfig } = config
		const agent = new MultiPageAgent({
			...agentConfig,
			instructions: systemInstruction ? { system: systemInstruction } : undefined,
		})
		agentRef.current = agent

		// Without this the core deletes the `ask_user` tool entirely, so an agent that
		// needs to ask something has no way to do it — it used to fall back to `done`,
		// which the non-terminal guardrail then rewrote into `wait`, looping until the
		// step budget ran out.
		agent.onAskUser = (question, options) => {
			const signal = options?.signal

			return new Promise<string>((resolve, reject) => {
				// Named so it can be removed on every exit path — answered or aborted.
				const onAbort = () => {
					settle()
					reject(new DOMException('Task stopped while awaiting an answer.', 'AbortError'))
				}

				const settle = () => {
					signal?.removeEventListener('abort', onAbort)
					answerRef.current = null
					setPendingQuestion(null)
				}

				if (signal?.aborted) {
					reject(new DOMException('Task already stopped.', 'AbortError'))
					return
				}

				answerRef.current = (answer: string) => {
					settle()
					resolve(answer)
				}

				setPendingQuestion({
					question,
					choices: options?.choices,
					inputType: options?.inputType,
				})

				// The rule wants removal in the effect's cleanup, but this listener belongs
				// to the promise, not the effect: `settle()` removes it on both the
				// answered and aborted paths, and the signal dies with the task anyway.
				// eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
				signal?.addEventListener('abort', onAbort)
			})
		}

		const handleStatusChange = (e: Event) => {
			const newStatus = agent.status as AgentStatus
			setStatus(newStatus)
			if (newStatus !== 'running') {
				setActivity(null)
			}
		}

		const handleHistoryChange = (e: Event) => {
			setHistory([...agent.history])
		}

		const handleActivity = (e: Event) => {
			const newActivity = (e as CustomEvent).detail as AgentActivity
			setActivity(newActivity)
		}

		agent.addEventListener('statuschange', handleStatusChange)
		agent.addEventListener('historychange', handleHistoryChange)
		agent.addEventListener('activity', handleActivity)

		return () => {
			agent.removeEventListener('statuschange', handleStatusChange)
			agent.removeEventListener('historychange', handleHistoryChange)
			agent.removeEventListener('activity', handleActivity)
			agent.dispose()
		}
	}, [config])

	const execute = useCallback(async (task: string, options?: ExecuteOptions) => {
		const agent = agentRef.current
		if (!agent) throw new Error('Agent not initialized')

		setCurrentTask(task)
		setHistory([])
		return agent.execute(task, options)
	}, [])

	const stop = useCallback(() => {
		agentRef.current?.stop()
	}, [])

	const configure = useCallback(
		async ({
			language,
			maxSteps,
			systemInstruction,
			experimentalLlmsTxt,
			experimentalIncludeAllTabs,
			disableNamedToolChoice,
			...llmConfig
		}: ExtConfig) => {
			await chrome.storage.local.set({ llmConfig })
			if (language) {
				await chrome.storage.local.set({ language })
			} else {
				await chrome.storage.local.remove('language')
			}
			const advancedConfig: AdvancedConfig = {
				maxSteps,
				systemInstruction,
				experimentalLlmsTxt,
				experimentalIncludeAllTabs,
				disableNamedToolChoice,
			}
			await chrome.storage.local.set({ advancedConfig })
			setConfig({ ...llmConfig, ...advancedConfig, language })
		},
		[]
	)

	const answerQuestion = useCallback((answer: string) => {
		// The resolver stored by `onAskUser` clears the pending state itself, so both
		// the answered and aborted paths tear down through the same code.
		answerRef.current?.(answer)
	}, [])

	return {
		status,
		history,
		activity,
		currentTask,
		config,
		pendingQuestion,
		answerQuestion,
		execute,
		stop,
		configure,
	}
}
