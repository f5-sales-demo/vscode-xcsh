// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

export interface ScopeRow {
  label: string;
  description?: string;
  detail?: string;
  group?: string;
  primary?: boolean;
  action?: () => void;
  details?: () => void;
}

export interface ScopeScreen {
  title: string;
  step: number;
  total: number;
  prompt: string;
  summary?: string[];
  status?: string;
  error?: boolean;
  busy?: boolean;
  rows?: ScopeRow[];
  back?: () => void;
  input?: {
    value: string;
    accept: string;
    change: (value: string) => void;
    submit: () => void;
  };
  search?: {
    value: string;
    change: (value: string) => void;
  };
}

export interface ScopeView {
  show(screen: ScopeScreen): void;
  dispose(): void;
}
