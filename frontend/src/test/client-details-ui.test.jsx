import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { ClientDetailsFields, detailsBody, detailsFrom } = await import('../features/clients/ClientDetails.jsx');

describe('client details', () => {
  it('sends only what was filled in for a new client, with the company fields', async () => {
    vi.spyOn(http, 'get').mockResolvedValue({ data: { success: true, data: [{ label: 'Level', type: 'dropdown', options: ['Primary'] }] } });
    let latest;
    const Form = () => {
      const [v, setV] = useState(() => detailsFrom(null));
      latest = v;
      return <ClientDetailsFields value={v} onChange={setV} />;
    };
    render(<Form />);
    expect(detailsBody(latest, false)).toEqual({});
    await userEvent.type(screen.getByLabelText(/^Tags/), 'VIP, Evening');
    await userEvent.selectOptions(await screen.findByLabelText('Level'), 'Primary');
    await waitFor(() => expect(detailsBody(latest, false)).toEqual({ tags: ['VIP', 'Evening'], custom: { Level: 'Primary' } }));
    expect(detailsBody(latest, true)).toMatchObject({ industry: null, tags: ['VIP', 'Evening'] });
  });
});
