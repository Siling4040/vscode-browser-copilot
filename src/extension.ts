import * as vscode from 'vscode';
import { BrowserPanelViewProvider } from './browserPanelView';
import { VscodeSessionHistoryStore } from './sessionStorage';

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel('Browser Copilot');
	const log = (line: string) => {
		const ts = new Date().toISOString().slice(11, 23);
		output.appendLine(`[${ts}] ${line}`);
	};
	const sessionStore = new VscodeSessionHistoryStore(context.globalStorageUri, log);
	const provider = new BrowserPanelViewProvider(
		context.extensionUri,
		output,
		sessionStore,
		context.globalState,
	);

	context.subscriptions.push(
		output,
		sessionStore,
		provider,
		vscode.window.registerWebviewViewProvider(
			BrowserPanelViewProvider.viewType,
			provider,
			{
				webviewOptions: {
					retainContextWhenHidden: true,
				},
			},
		),
		vscode.commands.registerCommand('browserCopilot.newChat', () => {
			void provider.newChat();
		}),
		vscode.commands.registerCommand('browserCopilot.clearChat', () => {
			void provider.clearActiveTab();
		}),
		vscode.commands.registerCommand('browserCopilot.closeTab', () => {
			void provider.closeActiveTab();
		}),
		vscode.commands.registerCommand('browserCopilot.nextTab', () => {
			provider.switchRelativeTab(1);
		}),
		vscode.commands.registerCommand('browserCopilot.previousTab', () => {
			provider.switchRelativeTab(-1);
		}),
		vscode.commands.registerCommand('browserCopilot.reconnect', () => {
			void provider.reconnect().catch(() => {});
		}),
		vscode.commands.registerCommand('browserCopilot.openSettings', () => {
			void vscode.commands.executeCommand('workbench.action.openSettings', 'browserCopilot');
		}),
	);
}

export function deactivate(): void {
	// Resources are disposed via context.subscriptions.
}
