import * as vscode from 'vscode';

const selectionDelays = [150, 350, 900];

interface Selection {
    project: vscode.Uri;
    name: string;
    logger: Console;
}

/** cpptools selects by name on its active workspace client, not by project URI. */
export class CppConfigurationSync implements vscode.Disposable {
    private pending?: Selection;
    private timer?: NodeJS.Timeout;
    private running = false;
    private disposed = false;

    request(selection?: Selection) {
        if (this.disposed) { return; }
        this.pending = selection;
        this.schedule(0);
    }

    editorChanged() {
        if (this.pending && (vscode.workspace.workspaceFolders || []).length > 1) {
            this.schedule(0);
        }
    }

    dispose() {
        this.disposed = true;
        if (this.timer) { clearTimeout(this.timer); }
        this.timer = undefined;
        this.pending = undefined;
    }

    private schedule(attempt: number) {
        if (this.timer) { clearTimeout(this.timer); }
        const selection = this.pending;
        if (!selection || this.running) { return; }
        // Let the file watcher see newly written configurations before selecting one.
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.apply(selection, attempt);
        }, selectionDelays[attempt]);
    }

    private matchesFolder(selection: Selection): boolean {
        if (selection !== this.pending) { return false; }
        const folder = vscode.workspace.getWorkspaceFolder(selection.project);
        if (!folder) { return false; }
        if ((vscode.workspace.workspaceFolders || []).length === 1) { return true; }
        const document = vscode.window.activeTextEditor?.document;
        return !!document && ['c', 'cpp', 'cuda-cpp'].includes(document.languageId) &&
            vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath === folder.uri.fsPath;
    }

    private async apply(selection: Selection, attempt: number) {
        this.running = true;
        try {
            if (!this.matchesFolder(selection)) { return; }
            const cpp = vscode.extensions.getExtension('ms-vscode.cpptools');
            const engine = vscode.workspace.getConfiguration('C_Cpp', selection.project).get<string>('intelliSenseEngine');
            if (!cpp || engine?.toLowerCase() === 'disabled') {
                this.pending = undefined;
                return;
            }
            if (!cpp.isActive) { await cpp.activate(); }
            const commands = await vscode.commands.getCommands(true);
            const readName = 'cpptools.activeConfigName';
            const canVerify = commands.includes(readName);
            if (!this.matchesFolder(selection)) { return; }
            if (!canVerify || await vscode.commands.executeCommand(readName) !== selection.name) {
                if (!this.matchesFolder(selection)) { return; }
                await vscode.commands.executeCommand('C_Cpp.ConfigurationSelect', selection.name);
                if (!this.matchesFolder(selection)) { return; }
                // Some versions silently ignore a name until c_cpp_properties.json is reloaded.
                if (canVerify && await vscode.commands.executeCommand(readName) !== selection.name) {
                    throw new Error('C/C++ 尚未选中该配置');
                }
            }
            if (this.pending === selection) { this.pending = undefined; }
        } catch (error) {
            if (this.pending === selection && attempt + 1 >= selectionDelays.length) {
                selection.logger.log(`[Warn] 无法切换 C/C++ 配置 "${selection.name}": ${error}`);
                this.pending = undefined;
            }
        } finally {
            this.running = false;
            if (this.pending && this.pending !== selection) { this.schedule(0); }
            else if (this.matchesFolder(selection)) { this.schedule(attempt + 1); }
        }
    }
}
