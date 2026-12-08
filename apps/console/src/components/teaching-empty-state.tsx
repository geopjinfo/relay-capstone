import type { JSX } from 'react';
import type { EmptyStateCopy } from '../copy/copy.js';
import { buttonClass } from './button.js';
import { EmptyState } from './empty-state.js';
import { Illustration } from './illustration.js';

/**
 * An empty list that teaches (REQ-366): the concept in one sentence, the next step as the one
 * action, and one link to read more. Text first, so it works the same in the Simple view.
 */
export function TeachingEmptyState(props: { copy: EmptyStateCopy }): JSX.Element {
  const { title, concept, action, link, illustration } = props.copy;
  return (
    <EmptyState
      title={title}
      action={
        <a href={action.href} className={buttonClass('secondary')}>
          {action.label}
        </a>
      }
    >
      <Illustration subject={illustration} />
      <p className="my-2">{concept}</p>
      <a href={link.href} target="_blank" rel="noreferrer">
        {link.label}
        <span className="visually-hidden"> (opens in a new tab)</span>
      </a>
    </EmptyState>
  );
}
