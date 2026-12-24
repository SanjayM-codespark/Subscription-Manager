import { describe, it, expect, vi, afterEach } from 'vitest';
import { startErrorScroll } from '../utils/scrollToError.js';

const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
let stop;
afterEach(() => { stop?.(); document.body.innerHTML = ''; });

const farAway = (el) => { el.getBoundingClientRect = () => ({ top: 4000, bottom: 4040, height: 40 }); el.scrollIntoView = vi.fn(); return el; };

describe('scroll to the first new error', () => {
  it('scrolls to the message that appears after a button is clicked', async () => {
    stop = startErrorScroll();
    document.body.innerHTML = '<form><button type="button">Save</button></form>';
    document.querySelector('button').click();
    const box = farAway(Object.assign(document.createElement('div'), { className: 'form-error', textContent: 'The subscription has ended' }));
    box.setAttribute('role', 'alert');
    document.querySelector('form').prepend(box);
    await frame();
    expect(box.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('goes to a field error and puts the cursor there', async () => {
    stop = startErrorScroll();
    document.body.innerHTML = '<form><div class="field"><input aria-invalid="false" /></div><button type="submit">Save</button></form>';
    document.querySelector('button').click();
    const field = farAway(document.querySelector('.field'));
    const input = document.querySelector('input');
    input.focus = vi.fn();
    field.classList.add('has-error');
    input.setAttribute('aria-invalid', 'true');
    await frame();
    expect(field.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(input.focus).toHaveBeenCalled();
  });

  it('does nothing when no button was clicked, and when the error is already in view', async () => {
    stop = startErrorScroll();
    document.body.innerHTML = '<div class="form-error" role="alert">Old</div><button>Save</button>';
    const early = farAway(document.querySelector('.form-error'));
    early.textContent = 'Changed without a click';
    await frame();
    expect(early.scrollIntoView).not.toHaveBeenCalled();
    document.querySelector('button').click();
    const near = document.createElement('div');
    near.className = 'form-error'; near.setAttribute('role', 'alert'); near.textContent = 'Visible';
    near.getBoundingClientRect = () => ({ top: 100, bottom: 140, height: 40 }); near.scrollIntoView = vi.fn();
    document.body.append(near);
    await frame();
    expect(near.scrollIntoView).not.toHaveBeenCalled();
  });
});
