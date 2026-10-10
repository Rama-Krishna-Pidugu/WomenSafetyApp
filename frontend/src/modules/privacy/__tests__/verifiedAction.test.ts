import { setVerifiedAction, runVerifiedAction, cancelVerifiedAction, hasVerifiedAction } from '../verifiedAction';

describe('verifiedAction gate', () => {
  it('does nothing until verification succeeds, then runs once', async () => {
    const fn = jest.fn();
    setVerifiedAction(fn);
    expect(fn).not.toHaveBeenCalled();
    await runVerifiedAction();
    await runVerifiedAction();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('failure discards the action', async () => {
    const fn = jest.fn();
    setVerifiedAction(fn);
    cancelVerifiedAction();
    expect(hasVerifiedAction()).toBe(false);
    await runVerifiedAction();
    expect(fn).not.toHaveBeenCalled();
  });
});
