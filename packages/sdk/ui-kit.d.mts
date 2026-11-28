import type { ReactElement, ReactNode } from 'react';

export function ViewIcon(props: { kind: string }): ReactElement;
export function AddButton(props: {
  tone: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
  hasPopup?: boolean;
  className?: string;
}): ReactElement;
export function RecordDialog(props: { title: string; onCancel: () => void; children: ReactNode }): ReactElement;
export function menuPosition(event: React.MouseEvent<HTMLButtonElement>): { x: number; y: number; trigger: HTMLElement };
export function ActionMenu(props: {
  position: ReturnType<typeof menuPosition>;
  actions: Array<[string, () => void]>;
  close: () => void;
  label: string;
}): ReactElement;
