// Setup for the unit-dom project: jest-dom matchers on vitest's expect, and a clean document
// after every test so nothing rendered by one test is visible to the next.
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
