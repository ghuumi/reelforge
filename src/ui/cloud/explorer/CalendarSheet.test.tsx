import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CalendarSheet } from './CalendarSheet';
import type { DayRange } from '../../../lib/cloud/transfers/cloudBrowse';
import type { CloudReadState } from '../../../lib/cloud/transfers/cloudActivity';

const harness = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0 }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.state)) harness.state[index] = typeof initial === 'function' ? initial() : initial;
    return [harness.state[index], (value: unknown) => {
      harness.state[index] = typeof value === 'function' ? value(harness.state[index]) : value;
    }];
  },
}));
vi.mock('../../shared/common', () => ({ Sheet: () => null }));

interface Props {
  children?: ReactNode;
  onClick?: () => void;
  'aria-pressed'?: boolean;
  type?: string;
  checked?: boolean;
  onChange?: (event: { target: { checked: boolean } }) => void;
}
const text = (node: ReactNode): string => {
  let result = '';
  Children.forEach(node, (child) => {
    if (typeof child === 'string' || typeof child === 'number') result += child;
    else if (isValidElement<Props>(child)) result += text(child.props.children);
  });
  return result;
};
const onChange = vi.fn();
const onReadStateChange = vi.fn();
const onClose = vi.fn();
let latest: ReactElement<Props>[] = [];
function render(value: DayRange | null = null, readState: CloudReadState | null = 'unread') {
  harness.cursor = 0;
  const nodes: ReactElement<Props>[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (isValidElement<Props>(child)) { nodes.push(child); visit(child.props.children); }
  });
  visit(CalendarSheet({ value, readState, onChange, onReadStateChange, onClose }));
  latest = nodes;
  return (label: string) => {
    const button = nodes.find((node) => node.type === 'button' && text(node) === label);
    if (!button) throw new Error(`Missing button ${label}`);
    return button.props;
  };
}
beforeEach(() => {
  harness.state = [];
  vi.clearAllMocks();
});

it('defaults to exactly one day even after tapping a different day', () => {
  expect(render()('On this date')['aria-pressed']).toBe(true);
  render()('10').onClick?.();
  render()('12').onClick?.();
  render()('Apply').onClick?.();
  const selected: DayRange = onChange.mock.calls[0][0];
  expect(selected.from).toBe(selected.to);
  expect(selected.from.endsWith('-12')).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
  expect(onReadStateChange).toHaveBeenCalledWith('unread');
});

it('preserves date ranges and collapses to one day when switching modes', () => {
  const range = { from: '2026-12-10', to: '2026-12-12' };
  expect(render(range)('Date range')['aria-pressed']).toBe(true);
  render(range)('On this date').onClick?.();
  render(range)('Apply').onClick?.();
  expect(onChange).toHaveBeenCalledWith({ from: '2026-12-10', to: '2026-12-10' });
});

it('allows a date span in reverse order and clearing the date filter', () => {
  render()('Date range').onClick?.();
  render()('12').onClick?.();
  render()('10').onClick?.();
  render()('Apply').onClick?.();
  const selected: DayRange = onChange.mock.calls[0][0];
  expect(selected.from.endsWith('-10')).toBe(true);
  expect(selected.to.endsWith('-12')).toBe(true);
  render()('Clear filters').onClick?.();
  expect(onChange).toHaveBeenLastCalledWith(null);
  expect(onReadStateChange).toHaveBeenLastCalledWith(null);
});

it('translates the View Unread checkbox directly into the cloud read-state enum', () => {
  render();
  const checkbox = latest.find((node) => node.type === 'input' && node.props.type === 'checkbox');
  expect(checkbox?.props.checked).toBe(true);
  checkbox?.props.onChange?.({ target: { checked: false } });
  render()('Apply').onClick?.();
  expect(onReadStateChange).toHaveBeenCalledWith(null);
});
