// Waiting inside the handler. Its own class, so the tests can skip the wait.
export class Pause {
    /** Resolves after `ms` milliseconds. */
    wait(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * The result of `work`, or `undefined` when it takes longer than `ms`. `work` is not stopped: it only stops being
     * waited for, and a failure that comes after that is dropped.
     */
    async within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
        // Once nobody waits for `work`, a late rejection would have no handler.
        work.catch(() => {});
        // Set at once, inside the promise below. Kept as a function so the timer's type can differ per runtime.
        let stopTimer!: () => void;
        const tooLate = new Promise<undefined>((resolve) => {
            const timer = setTimeout(() => resolve(undefined), ms);
            stopTimer = () => clearTimeout(timer);
        });
        try {
            return await Promise.race([work, tooLate]);
        } finally {
            stopTimer();
        }
    }
}
