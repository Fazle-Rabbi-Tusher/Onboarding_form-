// Proves the unit-dom project runs: display helpers rendered through React under jsdom.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { describeField, formatDate, formatLocal, formatNumber, sentence } from '../../src/lib/format.ts';

function Summary({ date, count }: { date: string | null; count: number | null }) {
  return (
    <dl>
      <dt>Start date</dt>
      <dd data-testid="date">{formatDate(date)}</dd>
      <dt>Seats</dt>
      <dd data-testid="count">{formatNumber(count)}</dd>
    </dl>
  );
}

describe('format helpers in the document', () => {
  it('renders calendar dates as DD/MM/YYYY without shifting the day', () => {
    render(<Summary date="2027-03-01" count={1250} />);
    expect(screen.getByTestId('date')).toHaveTextContent('01/03/2027');
    expect(screen.getByTestId('count')).toHaveTextContent('1,250');
  });

  it('renders a dash for missing values, and the previous render is gone', () => {
    render(<Summary date={null} count={null} />);
    expect(screen.getAllByTestId('date')).toHaveLength(1);
    expect(screen.getByTestId('date')).toHaveTextContent('—');
    expect(screen.getByTestId('count')).toHaveTextContent('—');
  });

  it('formats local times with the zone they were written in', () => {
    expect(formatLocal('2027-03-01T09:00', 'Australia/Sydney', '+11:00')).toBe('01/03/2027 09:00 Sydney time (UTC+11:00)');
    expect(formatLocal('nonsense')).toBe('—');
  });

  it('turns codes into sentences people can read', () => {
    expect(sentence('cancellation_review')).toBe('Cancellation review');
    expect(describeField('required')).toBe('This is required.');
    expect(describeField('something_new')).toBe('Something new.');
  });
});
