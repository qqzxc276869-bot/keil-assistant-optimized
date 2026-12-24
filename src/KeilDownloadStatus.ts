import * as vscode from 'vscode';
import { readKeilDownloadConfiguration } from './KeilProjectEditor';
import { detectDriver, driverKey, probeModeKey, useAutoProbe, canDetectProbe, debugDriverLabel, getProbeConnection, queryWindowsUsbDevices } from './KeilDownloadTools';

interface DownloadTarget {
    projectPath: string;
    targetName: string;
}

export class KeilDownloadStatus implements vscode.Disposable {
    private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 35);
    private selection?: DownloadTarget;
    private timer?: NodeJS.Timeout;
    private refreshing = false;
    private needsRefresh = false;

    constructor(private state: vscode.Memento, private uv4: () => string,
        private applyProbe: (selection: DownloadTarget, stillActive: () => boolean) => Promise<void>) {
        this.item.command = 'project.selectDownloadTool';
    }

    setTarget(selection?: DownloadTarget) {
        if (this.selection?.projectPath === selection?.projectPath && this.selection?.targetName === selection?.targetName) {
            return;
        }
        this.selection = selection;
        if (selection) {
            this.item.text = '$(plug) 下载工具';
            this.item.tooltip = '点击切换当前 Keil Target 的下载工具';
            this.item.show();
        } else {
            this.item.hide();
        }
        this.refresh();
    }

    refresh() {
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        const selection = this.selection;
        if (!selection) { return; }
        if (this.refreshing) { this.needsRefresh = true; return; }
        this.refreshing = true;
        this.update(selection).finally(() => {
            this.refreshing = false;
            if (!this.selection) { return; }
            if (this.needsRefresh) {
                this.needsRefresh = false;
                this.refresh();
            } else {
                this.timer = setTimeout(() => this.refresh(), 2000);
                this.timer.unref();
            }
        });
    }

    private async update(selection: DownloadTarget): Promise<void> {
        try {
            let config = await readKeilDownloadConfiguration(selection.projectPath, selection.targetName);
            const title = selection.targetName + ' · 点击切换 Keil 下载工具';
            const preference = this.state.get<boolean>(probeModeKey(selection.projectPath, selection.targetName));
            const auto = useAutoProbe(preference, config.mode, config.driver);
            const devices = auto || canDetectProbe(config.driver) ? await queryWindowsUsbDevices() : undefined;
            const detected = auto ? await detectDriver(this.uv4(), config.cpuDll, config.driver, devices) : undefined;
            if (this.selection !== selection || this.needsRefresh) { return; }
            if (detected && (config.mode !== 'debug' || config.missingMonitor || driverKey(config.driver) !== driverKey(detected.dll))) {
                await this.applyProbe(selection, () => this.selection === selection && !this.needsRefresh);
                config = await readKeilDownloadConfiguration(selection.projectPath, selection.targetName);
            }
            const driver = config.driver;
            const prefix = auto ? '$(plug) 自动 · ' : '$(plug) ';
            if (this.selection !== selection || this.needsRefresh) { return; }
            if (!driver) {
                this.item.text = prefix + (config.mode === 'external' ? '外部下载工具' : '选择下载工具');
                this.item.tooltip = title;
                return;
            }
            const state = getProbeConnection(driver, devices);
            this.item.text = prefix + debugDriverLabel(driver) + ' · ' + state.text;
            this.item.tooltip = title + (auto ? (detected && driverKey(driver) === driverKey(detected.dll) ? '\n当前 Target 已使用此驱动，插拔后自动切换。' :
                '\n未匹配到可用驱动，沿用工程配置。') : '\n使用工程指定的驱动。') + '\n' + state.detail + '\n目标板的 SWD/JTAG 通信情况可在 Keil 下载输出中查看。';
        } catch (error) {
            if (this.selection !== selection || this.needsRefresh) { return; }
            this.item.text = '$(plug) 下载工具 · 等待重试';
            this.item.tooltip = (<Error>error).message;
        }
    }

    dispose() {
        this.selection = undefined;
        if (this.timer) { clearTimeout(this.timer); }
        this.item.dispose();
    }
}
