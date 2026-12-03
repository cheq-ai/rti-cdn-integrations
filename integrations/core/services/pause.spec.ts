import { describe, it, expect, vi, afterEach } from 'vitest';
import { Pause } from './pause';

afterEach(() => {
    vi.useRealTimers();
});

describe('Pause.wait', () => {
    it('resolves after the given time, not before', async () => {
        // Arrange
        vi.useFakeTimers();
        const done = vi.fn();
        void new Pause().wait(1000).then(done);

        // Act & Assert
        await vi.advanceTimersByTimeAsync(999);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledOnce();
    });
});

describe('Pause.within', () => {
    it('gives the result of work that is done in time, and leaves no timer behind', async () => {
        // Arrange
        vi.useFakeTimers();

        // Act
        const result = await new Pause().within(1000, Promise.resolve('answer'));

        // Assert
        expect(result).toBe('answer');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('gives undefined when the work takes longer', async () => {
        // Arrange
        vi.useFakeTimers();
        const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 5000));

        // Act
        const waiting = new Pause().within(1000, slow);
        await vi.advanceTimersByTimeAsync(1000);

        // Assert
        expect(await waiting).toBeUndefined();
    });

    it('passes on a failure that comes in time', async () => {
        await expect(new Pause().within(1000, Promise.reject(new Error('failed')))).rejects.toThrow('failed');
    });

    it('drops a failure that comes after the time is up', async () => {
        // Arrange
        vi.useFakeTimers();
        const failsLate = new Promise<string>((_, reject) => setTimeout(() => reject(new Error('late failure')), 5000));

        // Act
        const waiting = new Pause().within(1000, failsLate);
        await vi.advanceTimersByTimeAsync(1000);
        const result = await waiting;
        await vi.advanceTimersByTimeAsync(5000);

        // Assert: no unhandled rejection fails the run
        expect(result).toBeUndefined();
    });
});
