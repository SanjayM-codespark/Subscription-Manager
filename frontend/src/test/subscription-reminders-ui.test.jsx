import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { createRule } = vi.hoisted(() => ({ createRule: vi.fn(() => Promise.resolve({})) }));

vi.mock('../api/index.js', () => ({ subscriptionReminders: { createRule }, business: {}, categories: {}, workspaces: {} }));
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', timezone: 'UTC' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { RuleModal, stepText } = await import('../features/subscriptionReminders/ReminderRulesPage.jsx');

describe('reminder rules', () => {
  it('describes a step in plain words', () => {
    expect(stepText({ offsetDays: -7, template: 'upcoming_renewal' }, 'renewal')).toBe('Upcoming renewal: 7 days before expiry');
    expect(stepText({ offsetDays: 0, template: 'payment_due' }, 'payment')).toBe('Payment due: on the due date');
  });

  it('turns "days before" into a negative offset', async () => {
    render(<RuleModal rule={{ type: 'renewal', name: '', sendTime: '09:00', skipWeekends: true, steps: [] }} onClose={() => {}} onDone={() => {}} />);
    await userEvent.type(screen.getByLabelText(/rule name/i), 'Tenancy');
    await userEvent.click(screen.getByRole('button', { name: /add reminder/i }));
    await userEvent.clear(screen.getByLabelText(/^days/i));
    await userEvent.type(screen.getByLabelText(/^days/i), '60');
    await userEvent.click(screen.getByRole('button', { name: /save rule/i }));
    await waitFor(() => expect(createRule).toHaveBeenCalled());
    expect(createRule.mock.calls[0][1].steps).toEqual([{ offsetDays: -60, template: 'upcoming_renewal', recipients: 'primary' }]);
  });
});
