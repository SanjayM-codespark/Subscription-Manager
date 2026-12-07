import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', timezone: 'Asia/Kolkata' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { range } = await import('../features/serviceTasks/ServiceTasksPage.jsx');
const { TasksPanel } = await import('../features/serviceTasks/TasksPanel.jsx');

const task = {
  id: 't1', subscriptionId: 's1', subscriptionNumber: 4, clientName: 'Test Parent', serviceName: 'Lift AMC', name: 'Lift visit', kind: 'visit',
  dueDate: '2027-01-01', status: 'scheduled', overdue: false, assignedUserId: null, assignedName: null, notes: null, checklist: [{ name: 'Site photos', received: false }],
};

describe('service tasks', () => {
  it('works out the days of a month, a week and a day', () => {
    expect(range('month', '2027-02-15')).toEqual({ from: '2027-02-01', to: '2027-02-28', prev: '2027-01-01', next: '2027-03-01' });
    expect(range('week', '2027-01-07')).toMatchObject({ from: '2027-01-04', to: '2027-01-10' });
    expect(range('day', '2027-01-01')).toMatchObject({ from: '2027-01-01', to: '2027-01-01', prev: '2026-12-31' });
  });

  it('sends only what was changed when a task is saved', async () => {
    vi.spyOn(http, 'get').mockImplementation((url) => Promise.resolve({ data: { success: true, data: url.endsWith('/members') ? [] : [task] } }));
    const patch = vi.spyOn(http, 'patch').mockResolvedValue({ data: { success: true, data: task } });
    render(<MemoryRouter><TasksPanel subscriptionId="s1" status="active" /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Open Lift visit 2027-01-01' }));
    await userEvent.click(screen.getByLabelText('Site photos'));
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'done');
    await userEvent.click(screen.getByRole('button', { name: 'Save task' }));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toEqual({ status: 'done', checklist: [{ name: 'Site photos', received: true }] });
  });
});
