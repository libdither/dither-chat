/** @jsxImportSource preact */
import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import { defaultClient, type ClientStore } from '../store.ts';

const ClientContext = createContext(defaultClient);

export function ClientProvider({ client, children }: { client: ClientStore; children?: ComponentChildren }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>;
}

export const useClient = () => useContext(ClientContext);
