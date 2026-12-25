export function SearchError({ message, retry, class: cls }: {
  message: string;
  retry: () => void;
  class: string;
}) {
  return (
    <div class={cls} role="alert">
      <span>{message}</span>{' '}
      <button type="button" class="link-btn" onClick={retry}>Retry</button>
    </div>
  );
}
