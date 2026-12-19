import * as cp from 'child_process';
import { EventEmitter } from 'events';

export interface AcpSshConfig {
	remoteHost: string;
	remoteAgyCommand: string;
	remoteCwd: string;
	remoteMcpPort: number;
	localMcpPort: number;
	mcpAuthToken: string;
	sshArgs: string[];
	dangerouslySkipPermissions: boolean;
	model: string;
}

export interface AcpModelInfo {
	modelId: string;
	name: string;
}

export interface AcpConnectionInfo {
	remoteHost: string;
	remoteMcpPort: number;
	localMcpPort: number;
	remoteCwd: string;
	sessionId: string;
	agentName: string;
	agentVersion: string;
	availableModels: AcpModelInfo[];
	currentModelId: string;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: string;
}

export interface AcpPermissionRequest {
	requestId: string | number;
	toolName: string;
	title: string;
	options: AcpPermissionOption[];
	raw: Record<string, unknown>;
}

export interface AcpSessionUpdateEvent {
	sessionId: string;
	update: Record<string, unknown>;
}

interface PendingRpc {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer?: NodeJS.Timeout;
}

export class AcpSshClient extends EventEmitter {
	private proc: cp.ChildProcessWithoutNullStreams | undefined;
	private stdoutBuffer = '';
	private stderrBuffer = '';
	private stderrTail: string[] = [];
	private nextRpcId = 1;
	private readonly pending = new Map<number, PendingRpc>();

	private allocatedRemotePort = 0;
	private remoteHome = '';
	private sessionId = '';
	private connectionInfo: AcpConnectionInfo | undefined;
	private connectingPromise: Promise<AcpConnectionInfo> | undefined;
	private disposed = false;

	constructor(private readonly log: (line: string) => void) {
		super();
	}

	public get isConnected(): boolean {
		return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.sessionId);
	}

	public get info(): AcpConnectionInfo | undefined {
		return this.connectionInfo;
	}

	public async connect(config: AcpSshConfig): Promise<AcpConnectionInfo> {
		if (this.connectingPromise) {
			return this.connectingPromise;
		}
		this.connectingPromise = this.doConnect(config);
		try {
			return await this.connectingPromise;
		} finally {
			this.connectingPromise = undefined;
		}
	}

	private async doConnect(config: AcpSshConfig): Promise<AcpConnectionInfo> {
		this.disconnect();
		this.disposed = false;
		this.stderrTail = [];
		this.allocatedRemotePort = config.remoteMcpPort > 0 ? config.remoteMcpPort : 0;
		this.remoteHome = '';
		this.sessionId = '';
		this.connectionInfo = undefined;

		const host = config.remoteHost.trim();
		if (!host) {
			throw new Error('Setting "browserCopilot.remoteHost" is empty. Set an SSH host (e.g. "nas").');
		}

		let agyCmd = config.remoteAgyCommand.trim() || 'agy acp';
		if (config.dangerouslySkipPermissions && !agyCmd.includes('--dangerously-skip-permissions')) {
			agyCmd = `${agyCmd} --dangerously-skip-permissions`;
		}

		const remoteShellCmd = `printf '__BROWSER_COPILOT_HOME__=%s\\n' "$HOME" >&2; export PATH="$HOME/.local/bin:$PATH"; exec ${agyCmd}`;
		const forwardSpec = `127.0.0.1:${config.remoteMcpPort}:127.0.0.1:${config.localMcpPort}`;
		const sshArgs = [
			'-T',
			'-o', 'BatchMode=yes',
			'-o', 'ExitOnForwardFailure=yes',
			'-o', 'ServerAliveInterval=15',
			'-o', 'ServerAliveCountMax=3',
			'-R', forwardSpec,
			...config.sshArgs,
			host,
			remoteShellCmd,
		];

		this.log(`[SSH] Spawning: ssh ${sshArgs.slice(0, -1).join(' ')} <remote-acp-cmd>`);

		let resolvePort: ((port: number) => void) | undefined;
		let rejectPort: ((err: Error) => void) | undefined;
		const portReady = this.allocatedRemotePort > 0
			? Promise.resolve(this.allocatedRemotePort)
			: new Promise<number>((resolve, reject) => {
				resolvePort = resolve;
				rejectPort = reject;
			});

		const proc = cp.spawn('ssh', sshArgs, {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: process.env,
		});
		this.proc = proc;

		proc.stdout.setEncoding('utf8');
		proc.stderr.setEncoding('utf8');

		proc.stdout.on('data', (chunk: string) => {
			this.handleStdoutChunk(chunk);
		});

		proc.stderr.on('data', (chunk: string) => {
			this.handleStderrChunk(chunk, (port) => {
				if (this.allocatedRemotePort === 0) {
					this.allocatedRemotePort = port;
					this.log(`[SSH] Reverse tunnel allocated remote port 127.0.0.1:${port} -> local 127.0.0.1:${config.localMcpPort}`);
					resolvePort?.(port);
				}
			});
		});

		proc.on('error', (err) => {
			this.log(`[SSH] Process error: ${err.message}`);
			rejectPort?.(err);
			this.failAllPending(err);
			this.emit('disconnected', err.message);
		});

		proc.on('exit', (code, signal) => {
			const tail = this.stderrTail.slice(-6).join(' | ');
			const reason = `SSH/ACP exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`;
			this.log(`[SSH] ${reason}`);
			const err = new Error(reason);
			rejectPort?.(err);
			this.failAllPending(err);
			this.proc = undefined;
			this.sessionId = '';
			this.connectionInfo = undefined;
			if (!this.disposed) {
				this.emit('disconnected', reason);
			}
		});

		const remotePort = await withTimeout(
			portReady,
			20000,
			'Timed out waiting for SSH reverse tunnel port allocation. Check SSH connectivity and sshd AllowTcpForwarding.',
		);

		this.log('[ACP] Sending initialize...');
		const initResult = (await this.sendRequest('initialize', {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: {
				name: 'vscode-browser-copilot',
				version: '0.2.0',
			},
		}, 25000)) as Record<string, unknown>;

		const agentInfo = (initResult?.agentInfo ?? {}) as Record<string, unknown>;
		const agentName = typeof agentInfo.name === 'string' ? agentInfo.name : 'Antigravity ACP';
		const agentVersion = typeof agentInfo.version === 'string' ? agentInfo.version : '';
		this.log(`[ACP] Initialized: ${agentName} ${agentVersion}`);

		const resolvedCwd = config.remoteCwd.trim() || this.remoteHome || '/';
		const info = await this.createSession({
			remoteHost: host,
			remoteMcpPort: remotePort,
			localMcpPort: config.localMcpPort,
			mcpAuthToken: config.mcpAuthToken,
			remoteCwd: resolvedCwd,
			agentName,
			agentVersion,
			preferredModel: config.model.trim(),
		});

		return info;
	}

	public async newSession(config: AcpSshConfig): Promise<AcpConnectionInfo> {
		if (!this.proc || this.proc.killed || this.proc.exitCode !== null || !this.connectionInfo) {
			return await this.connect(config);
		}
		const resolvedCwd = config.remoteCwd.trim() || this.remoteHome || this.connectionInfo.remoteCwd || '/';
		return await this.createSession({
			remoteHost: this.connectionInfo.remoteHost,
			remoteMcpPort: this.connectionInfo.remoteMcpPort,
			localMcpPort: this.connectionInfo.localMcpPort,
			mcpAuthToken: config.mcpAuthToken,
			remoteCwd: resolvedCwd,
			agentName: this.connectionInfo.agentName,
			agentVersion: this.connectionInfo.agentVersion,
			preferredModel: config.model.trim(),
		});
	}

	private async createSession(opts: {
		remoteHost: string;
		remoteMcpPort: number;
		localMcpPort: number;
		mcpAuthToken: string;
		remoteCwd: string;
		agentName: string;
		agentVersion: string;
		preferredModel: string;
	}): Promise<AcpConnectionInfo> {
		const mcpUrl = `http://127.0.0.1:${opts.remoteMcpPort}/mcp`;
		this.log(`[ACP] Creating session (cwd=${opts.remoteCwd}, mcp=${mcpUrl})`);

		const res = (await this.sendRequest('session/new', {
			cwd: opts.remoteCwd,
			mcpServers: [
				{
					type: 'http',
					name: 'vscode-browser',
					url: mcpUrl,
					headers: [
						{
							name: 'Authorization',
							value: `Bearer ${opts.mcpAuthToken}`,
						},
					],
				},
			],
		}, 30000)) as Record<string, unknown>;

		const sessionId = typeof res?.sessionId === 'string' ? res.sessionId : '';
		if (!sessionId) {
			throw new Error('ACP session/new did not return a sessionId.');
		}
		this.sessionId = sessionId;

		const modelsObj = (res?.models ?? {}) as Record<string, unknown>;
		const rawModels = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
		const availableModels: AcpModelInfo[] = rawModels
			.map((m) => m as Record<string, unknown>)
			.filter((m) => typeof m.modelId === 'string')
			.map((m) => ({
				modelId: String(m.modelId),
				name: typeof m.name === 'string' ? m.name : String(m.modelId),
			}));

		let currentModelId = typeof modelsObj.currentModelId === 'string'
			? modelsObj.currentModelId
			: (availableModels[0]?.modelId ?? '');

		if (opts.preferredModel && opts.preferredModel !== currentModelId) {
			try {
				await this.sendRequest('session/set_model', {
					sessionId,
					modelId: opts.preferredModel,
				}, 10000);
				currentModelId = opts.preferredModel;
				this.log(`[ACP] Selected model: ${currentModelId}`);
			} catch (err) {
				this.log(`[ACP] Could not set model "${opts.preferredModel}": ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		this.connectionInfo = {
			remoteHost: opts.remoteHost,
			remoteMcpPort: opts.remoteMcpPort,
			localMcpPort: opts.localMcpPort,
			remoteCwd: opts.remoteCwd,
			sessionId,
			agentName: opts.agentName,
			agentVersion: opts.agentVersion,
			availableModels,
			currentModelId,
		};

		this.log(`[ACP] Session ready: ${sessionId}`);
		return this.connectionInfo;
	}

	public async setModel(modelId: string): Promise<void> {
		if (!this.sessionId) {
			throw new Error('Not connected to an ACP session.');
		}
		await this.sendRequest('session/set_model', {
			sessionId: this.sessionId,
			modelId,
		}, 10000);
		if (this.connectionInfo) {
			this.connectionInfo = { ...this.connectionInfo, currentModelId: modelId };
		}
	}

	public async sendPrompt(text: string): Promise<Record<string, unknown>> {
		if (!this.sessionId) {
			throw new Error('ACP session is not active.');
		}
		const res = await this.sendRequest('session/prompt', {
			sessionId: this.sessionId,
			prompt: [{ type: 'text', text }],
		});
		return (res ?? {}) as Record<string, unknown>;
	}

	public cancelTurn(): void {
		if (!this.proc || !this.sessionId) {
			return;
		}
		this.writeJson({
			jsonrpc: '2.0',
			method: 'session/cancel',
			params: { sessionId: this.sessionId },
		});
	}

	public respondPermission(requestId: string | number, optionId: string | null): void {
		if (!this.proc) {
			return;
		}
		const outcome = optionId
			? { outcome: 'selected', optionId }
			: { outcome: 'cancelled' };
		this.writeJson({
			jsonrpc: '2.0',
			id: requestId,
			result: { outcome },
		});
	}

	public disconnect(): void {
		this.disposed = true;
		const proc = this.proc;
		this.proc = undefined;
		this.sessionId = '';
		this.connectionInfo = undefined;
		this.failAllPending(new Error('Disconnected from remote ACP server.'));

		if (proc && !proc.killed) {
			try {
				proc.stdin.end();
			} catch {
				// ignore
			}
			try {
				proc.kill('SIGTERM');
			} catch {
				// ignore
			}
			setTimeout(() => {
				if (proc.exitCode === null && !proc.killed) {
					try {
						proc.kill('SIGKILL');
					} catch {
						// ignore
					}
				}
			}, 1500);
		}
	}

	public dispose(): void {
		this.disconnect();
		this.removeAllListeners();
	}

	private sendRequest(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
		if (!this.proc || this.proc.killed || this.proc.exitCode !== null) {
			return Promise.reject(new Error('SSH/ACP process is not running.'));
		}

		const id = this.nextRpcId++;
		return new Promise((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			if (timeoutMs && timeoutMs > 0) {
				timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error(`ACP request timed out: ${method}`));
				}, timeoutMs);
			}
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.writeJson({
					jsonrpc: '2.0',
					id,
					method,
					params,
				});
			} catch (err) {
				this.pending.delete(id);
				if (timer) {
					clearTimeout(timer);
				}
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private writeJson(payload: unknown): void {
		if (!this.proc || !this.proc.stdin.writable) {
			throw new Error('SSH stdin is not writable.');
		}
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private handleStdoutChunk(chunk: string): void {
		this.stdoutBuffer += chunk;
		let nlIndex = this.stdoutBuffer.indexOf('\n');
		while (nlIndex !== -1) {
			const line = this.stdoutBuffer.slice(0, nlIndex).trim();
			this.stdoutBuffer = this.stdoutBuffer.slice(nlIndex + 1);
			if (line) {
				this.handleStdoutLine(line);
			}
			nlIndex = this.stdoutBuffer.indexOf('\n');
		}
	}

	private handleStdoutLine(line: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.log(`[ACP stdout non-JSON] ${line.slice(0, 300)}`);
			return;
		}

		const hasId = msg.id !== undefined && msg.id !== null;
		const method = typeof msg.method === 'string' ? msg.method : undefined;

		if (hasId && !method) {
			const idNum = Number(msg.id);
			const entry = this.pending.get(idNum);
			if (entry) {
				this.pending.delete(idNum);
				if (entry.timer) {
					clearTimeout(entry.timer);
				}
				if (msg.error && typeof msg.error === 'object') {
					const errObj = msg.error as Record<string, unknown>;
					const errMsg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
					entry.reject(new Error(`ACP error (${String(errObj.code ?? '')}): ${errMsg}`));
				} else {
					entry.resolve(msg.result);
				}
			}
			return;
		}

		if (method === 'session/update') {
			const params = (msg.params ?? {}) as Record<string, unknown>;
			const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
			const update = (params.update ?? {}) as Record<string, unknown>;
			const evt: AcpSessionUpdateEvent = { sessionId: sid, update };
			this.emit('update', evt);
			return;
		}

		if (hasId && method === 'session/request_permission') {
			const params = (msg.params ?? {}) as Record<string, unknown>;
			const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
			const rawOptions = Array.isArray(params.options) ? params.options : [];
			const options: AcpPermissionOption[] = rawOptions
				.map((o) => o as Record<string, unknown>)
				.filter((o) => typeof o.optionId === 'string')
				.map((o) => ({
					optionId: String(o.optionId),
					name: typeof o.name === 'string' ? o.name : String(o.optionId),
					kind: typeof o.kind === 'string' ? o.kind : undefined,
				}));

			const req: AcpPermissionRequest = {
				requestId: msg.id as string | number,
				toolName: typeof toolCall.name === 'string' ? toolCall.name : 'tool',
				title: typeof toolCall.title === 'string' ? toolCall.title : (typeof toolCall.name === 'string' ? toolCall.name : 'Permission requested'),
				options,
				raw: params,
			};

			if (this.listenerCount('permissionRequest') > 0) {
				this.emit('permissionRequest', req);
			} else {
				const allow = options.find((o) => o.kind?.startsWith('allow')) ?? options[0];
				this.respondPermission(req.requestId, allow ? allow.optionId : null);
			}
			return;
		}

		if (hasId && method) {
			this.log(`[ACP] Unhandled server request: ${method}`);
			this.writeJson({
				jsonrpc: '2.0',
				id: msg.id,
				error: { code: -32601, message: `Client does not support method: ${method}` },
			});
		}
	}

	private handleStderrChunk(chunk: string, onPortAllocated: (port: number) => void): void {
		this.stderrBuffer += chunk;
		let nlIndex = this.stderrBuffer.indexOf('\n');
		while (nlIndex !== -1) {
			const rawLine = this.stderrBuffer.slice(0, nlIndex).replace(/\r$/, '');
			this.stderrBuffer = this.stderrBuffer.slice(nlIndex + 1);
			if (!rawLine) {
				nlIndex = this.stderrBuffer.indexOf('\n');
				continue;
			}

			const homeMatch = rawLine.match(/^__BROWSER_COPILOT_HOME__=(.+)$/);
			if (homeMatch) {
				this.remoteHome = homeMatch[1].trim();
				this.log(`[SSH] Remote $HOME: ${this.remoteHome}`);
				nlIndex = this.stderrBuffer.indexOf('\n');
				continue;
			}

			const portMatch = rawLine.match(/Allocated port (\d+) for remote forward/i);
			if (portMatch) {
				const port = Number(portMatch[1]);
				if (Number.isInteger(port) && port > 0) {
					onPortAllocated(port);
				}
			}

			this.stderrTail.push(rawLine);
			if (this.stderrTail.length > 30) {
				this.stderrTail.shift();
			}
			this.log(`[SSH/ACP stderr] ${rawLine}`);
			nlIndex = this.stderrBuffer.indexOf('\n');
		}
	}

	private failAllPending(err: Error): void {
		for (const [, entry] of this.pending) {
			if (entry.timer) {
				clearTimeout(entry.timer);
			}
			entry.reject(err);
		}
		this.pending.clear();
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolve(val);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}
