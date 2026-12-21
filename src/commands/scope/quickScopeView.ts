// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import type { ScopeScreen, ScopeView } from './scopeView';

interface ScopePickItem extends vscode.QuickPickItem {
  action?: () => void;
  details?: () => void;
}

const detailsButton: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('info'),
  tooltip: vscode.l10n.t('Details'),
};

export class QuickScopeView implements ScopeView {
  private input?: vscode.InputBox;
  private picker?: vscode.QuickPick<ScopePickItem>;
  private screen?: ScopeScreen;
  private listeners: vscode.Disposable[] = [];

  constructor(private readonly cancel: () => void) {}

  show(screen: ScopeScreen): void {
    const previous = this.screen;
    this.screen = screen;
    if (screen.input) {
      if (!this.input || previous?.step !== screen.step) {
        this.closeInput();
        const input = vscode.window.createInputBox();
        this.input = input;
        input.value = screen.input.value;
        this.listen(input);
        this.listeners.push(
          input.onDidChangeValue((value) => this.screen?.input?.change(value)),
          input.onDidAccept(() => this.screen?.input?.submit()),
        );
      }
      this.configure(this.input, screen);
      this.input.prompt = [screen.prompt, ...(screen.summary ?? [])].join(' · ');
      this.input.validationMessage = screen.status;
      this.input.show();
      return;
    }

    if (!this.picker) {
      this.closeInput();
      const picker = vscode.window.createQuickPick<ScopePickItem>();
      this.picker = picker;
      picker.matchOnDescription = true;
      picker.matchOnDetail = true;
      this.listen(picker);
      this.listeners.push(
        picker.onDidChangeValue((value) => this.screen?.search?.change(value)),
        picker.onDidTriggerItemButton(({ item }) => {
          if (picker.items.includes(item)) {
            item.details?.();
          }
        }),
        picker.onDidAccept(() => {
          const selected = picker.selectedItems[0];
          if (selected && picker.items.includes(selected)) {
            selected.action?.();
          }
        }),
      );
    }
    const picker = this.picker;
    this.configure(picker, screen);
    picker.placeholder = screen.prompt;
    if (screen.status && (screen.error || screen.search)) {
      picker.title = `${screen.title} · ${screen.status}`;
    }
    if (screen.search) {
      picker.value = screen.search.value;
    } else if (previous?.step !== screen.step || previous.search) {
      picker.value = '';
    }
    const active = picker.activeItems[0];
    const items: ScopePickItem[] = (screen.summary ?? []).map((label) => ({ label, alwaysShow: true }));
    let group: string | undefined;
    for (const row of screen.rows ?? []) {
      if (row.group && row.group !== group) {
        group = row.group;
        items.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
      }
      items.push({
        ...row,
        ...(row.details && { buttons: [detailsButton] }),
        ...((screen.search || !row.action) && { alwaysShow: true }),
      });
    }
    picker.items = items;
    const selected =
      previous?.step === screen.step &&
      previous.prompt === screen.prompt &&
      !(previous.busy && screen.search?.value.trim()) &&
      items.find(
        (item) =>
          item.action &&
          item.label === active?.label &&
          item.description === active.description &&
          item.detail === active.detail,
      );
    const focus = selected || items.find((item) => item.action);
    if (focus) {
      picker.activeItems = [focus];
    }
    picker.show();
  }

  private configure(input: vscode.InputBox | vscode.QuickPick<ScopePickItem>, screen: ScopeScreen): void {
    input.title = screen.title;
    input.step = screen.step;
    input.totalSteps = screen.total;
    input.ignoreFocusOut = true;
    input.busy = screen.busy ?? false;
    input.buttons = screen.back ? [vscode.QuickInputButtons.Back] : [];
  }

  private listen(input: vscode.InputBox | vscode.QuickPick<ScopePickItem>): void {
    this.listeners.push(
      input.onDidHide(() => this.cancel()),
      input.onDidTriggerButton(() => this.screen?.back?.()),
    );
  }

  private closeInput(): void {
    for (const listener of this.listeners.splice(0)) {
      listener.dispose();
    }
    this.picker?.dispose();
    this.input?.dispose();
    this.picker = undefined;
    this.input = undefined;
  }

  dispose(): void {
    this.closeInput();
    this.screen = undefined;
  }
}

export function promptScopeToken(title: string, value: string, total: number, signal: AbortSignal) {
  return new Promise<{ value: string; action: 'accept' | 'back' } | undefined>((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const input = vscode.window.createInputBox();
    input.title = title;
    input.prompt = vscode.l10n.t('API token');
    input.password = true;
    input.ignoreFocusOut = true;
    input.step = 2;
    input.totalSteps = total;
    input.value = value;
    input.buttons = [vscode.QuickInputButtons.Back];
    const finish = (action?: 'accept' | 'back') => {
      const result = action ? { value: input.value, action } : undefined;
      for (const listener of listeners) {
        listener.dispose();
      }
      signal.removeEventListener('abort', abort);
      input.dispose();
      resolve(result);
    };
    const abort = () => finish();
    const listeners = [
      input.onDidHide(abort),
      input.onDidTriggerButton(() => finish('back')),
      input.onDidAccept(() => {
        if (input.value.trim()) {
          finish('accept');
        } else {
          input.validationMessage = vscode.l10n.t('Enter an API token.');
        }
      }),
    ];
    signal.addEventListener('abort', abort, { once: true });
    input.show();
  });
}
