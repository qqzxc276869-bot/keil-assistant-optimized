import * as vscode from 'vscode';
import { File } from '../lib/node_utility/File';

let _instance: ResourceManager | undefined;

const dirList: string[] = [
    File.sep + 'bin',
    File.sep + 'res',
    File.sep + 'res' + File.sep + 'icons'
];

export class ResourceManager {

    private extensionDir: File;
    private dirMap: Map<string, File>;
    private iconMap: Map<string, string>;

    private constructor(context: vscode.ExtensionContext) {
        this.extensionDir = new File(context.extensionPath);
        this.dirMap = new Map();
        this.iconMap = new Map();
        this.init();
    }

    static getInstance(context?: vscode.ExtensionContext): ResourceManager {
        if (_instance === undefined) {
            if (context) {
                _instance = new ResourceManager(context);
            } else {
                throw Error('context can\'t be undefined');
            }
        }
        return _instance;
    }

    private init() {
        // init dirs
        for (const path of dirList) {
            const f = new File(this.extensionDir.path + path);
            if (f.IsDir()) {
                this.dirMap.set(f.noSuffixName, f);
            }
        }

        // init icons
        const iconDir = this.dirMap.get('icons');
        if (iconDir) {
            for (const icon of iconDir.GetList([/\.svg$/i], File.EMPTY_FILTER)) {
                this.iconMap.set(icon.noSuffixName, icon.path);
            }
        }
    }

    private getAppConfig(): vscode.WorkspaceConfiguration {
        return vscode.workspace.getConfiguration('KeilAssistant');
    }

    getBuilderExe(): string {
        return this.dirMap.get('bin')?.path + File.sep + 'Uv4Caller.exe';
    }

    getC51UV4Path(): string {
        return this.getAppConfig().get<string>('C51.Uv4Path') || 'null';
    }

    getArmUV4Path(): string {
        return this.getAppConfig().get<string>('MDK.Uv4Path') || 'null';
    }
    
    getProjectExcludeList(project: vscode.Uri): string[] {
        return this.getProjectPaths(vscode.workspace.getConfiguration('KeilAssistant', project).get('Project.ExcludeList'));
    }

    getProjectFileLocationList(): string[] {
        const config = vscode.workspace.getConfiguration('KeilAssistant', null);
        return this.getProjectPaths(config.get('Project.FileLocationList'));
    }

    getFolderProjectFileLocations(folder: vscode.Uri): string[] {
        const config = vscode.workspace.getConfiguration('KeilAssistant', folder);
        return this.getProjectPaths(config.inspect('Project.FileLocationList')?.workspaceFolderValue);
    }

    private getProjectPaths(value: unknown): string[] {
        return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim()) : [];
    }

    getIconByName(name: string): string | undefined {
        return this.iconMap.get(name);
    }
}
