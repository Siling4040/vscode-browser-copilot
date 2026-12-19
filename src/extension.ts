import * as vscode from 'vscode';
import { BrowserPanelViewProvider } from './browserPanelView';

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel('Browser Copilot');
	const provider = new BrowserPanelViewProvider(output);

	context.subscriptions.push(
		output,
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
