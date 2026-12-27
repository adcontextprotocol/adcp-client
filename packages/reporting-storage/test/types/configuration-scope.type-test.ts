import type { ReportingLedgerConfigurationV1 } from '@adcp/sdk/reporting/ledger';
import {
  PostgresReportingLedgerStore,
  type ConfigurationInsertV1,
  type ConfigurationReaderV1,
  type ConfigurationWorkV1,
  type ConfigurationScopeStoreV1,
  type ConfigurationCommitV1,
  type ReportingConfigurationCommitUnknownError,
  type ReportingPgPool,
} from '../../src/postgres';

type Assert<Value extends true> = Value;
type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false;

type ReaderHasOnlyEnlistedRead = Assert<Equal<keyof ConfigurationReaderV1, 'listConfigurations'>>;
type WorkHasOnlyReadAndInsert = Assert<Equal<keyof ConfigurationWorkV1, 'listConfigurations' | 'putConfiguration'>>;
type UnsupportedInputFieldsAreAbsent = Assert<
  Equal<NonNullable<ConfigurationInsertV1['subscription' | 'owedSet' | 'historyStart' | 'historyStartOrdinal']>, never>
>;
type OuterOutcomeRequiresCommit = Assert<Equal<ConfigurationCommitV1<string>['outcome'], 'committed'>>;
type UnknownHasNoProvisionalValue = Assert<
  Equal<'value' extends keyof ReportingConfigurationCommitUnknownError ? true : false, false>
>;
type FinalValidationIsMandatory = Assert<
  Equal<Parameters<ConfigurationScopeStoreV1['withConfigurationScope']>['length'], 3>
>;
type StandaloneResultRetained = Assert<
  Equal<
    Awaited<ReturnType<PostgresReportingLedgerStore['putConfiguration']>>,
    { inserted: boolean; value: ReportingLedgerConfigurationV1 }
  >
>;

declare const pool: ReportingPgPool;
declare const input: ConfigurationInsertV1;
declare const fullConfiguration: ReportingLedgerConfigurationV1;
const store: ConfigurationScopeStoreV1 = new PostgresReportingLedgerStore(pool);
const supported: Promise<ConfigurationCommitV1<number>> = store.withConfigurationScope(
  { accountId: 'account', deliveryConfigIds: ['family'], deadline: new Date() },
  async scope => (await scope.putConfiguration(input)).record.delivery_config_version,
  async (reader, effects) => {
    const records = await reader.listConfigurations();
    const retained: readonly ReportingLedgerConfigurationV1[] = records.map(record => record.data);
    void retained;
    void effects;
  }
);

class CallbackValue {
  constructor(readonly label: string) {}

  describe(): string {
    return this.label;
  }
}

const classResult = store.withConfigurationScope(
  { accountId: 'account', deliveryConfigIds: ['family'], deadline: new Date() },
  async () => new CallbackValue('value'),
  async () => undefined
);
const callbackFunction = (value: number): string => String(value);
const functionResult = store.withConfigurationScope(
  { accountId: 'account', deliveryConfigIds: ['family'], deadline: new Date() },
  async () => callbackFunction,
  async () => undefined
);
type ClassCallbackTypeRetained = Assert<Equal<Awaited<typeof classResult>['value'], CallbackValue>>;
type FunctionCallbackTypeRetained = Assert<Equal<Awaited<typeof functionResult>['value'], typeof callbackFunction>>;

const minimalPool: ReportingPgPool = {
  query: async () => ({ rows: [], rowCount: 0 }),
  connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }),
};
const standalone = new PostgresReportingLedgerStore(minimalPool).putConfiguration(fullConfiguration);

void supported;
void standalone;
export type ConfigurationScopeSurface = [
  ReaderHasOnlyEnlistedRead,
  WorkHasOnlyReadAndInsert,
  UnsupportedInputFieldsAreAbsent,
  OuterOutcomeRequiresCommit,
  UnknownHasNoProvisionalValue,
  FinalValidationIsMandatory,
  StandaloneResultRetained,
  ClassCallbackTypeRetained,
  FunctionCallbackTypeRetained,
];
