import { useId, useState, type JSX, type SyntheticEvent } from 'react';

/** WCAG 3.3.8: a plain labelled password field, so paste and password managers work (REQ-084). */
export function TokenPage(props: {
  onSubmit: (token: string) => void;
  expired: boolean;
}): JSX.Element {
  const inputId = useId();
  const [value, setValue] = useState('');
  const submit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const token = value.trim();
    if (token !== '') props.onSubmit(token);
  };
  return (
    <main className="mx-auto max-w-[40rem] px-4 py-8">
      <h1>Relay console</h1>
      {props.expired && <p role="alert">The api refused the token. Enter it again.</p>}
      <form onSubmit={submit}>
        <label htmlFor={inputId}>API token</label>
        <input
          id={inputId}
          name="token"
          type="password"
          autoComplete="current-password"
          required
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
        <button type="submit">Continue</button>
      </form>
      <p>The token stays in this tab only and is cleared when the tab closes.</p>
    </main>
  );
}
