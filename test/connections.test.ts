import { describe, expect, it } from 'vitest';
import { connectionList, hiddenConnection, unknowns } from '../src/ai/normalize';
import { askPrompt, connectionsPrompt, explainPrompt, lessonPrompt, mapContext } from '../src/ai/prompts';
import { appliesTo, connectionPaths, connectionsText, verifyConnections } from '../src/scan/connections';
import type { RepoFile } from '../src/scan/digest';
import { indexRepo } from '../src/scan/repoIndex';
import type { HiddenConnection } from '../src/store/types';

const file = (path: string, text: string): RepoFile => ({ path, text, size: text.length });

/** A small clean-architecture .NET API: the handler can't see what wires it up or runs around it. */
const api: RepoFile[] = [
  file('src/Api/Api.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>'),
  file(
    'src/Api/Program.cs',
    [
      'var builder = WebApplication.CreateBuilder(args);',
      'builder.Services.AddMediatR(cfg => cfg.RegisterServicesFromAssembly(typeof(Program).Assembly));',
      'builder.Services.AddTransient(typeof(IPipelineBehavior<,>), typeof(ValidationBehavior<,>));',
      'builder.Services.AddTransient(typeof(IPipelineBehavior<,>), typeof(TransactionBehavior<,>));',
      'builder.Services.AddValidatorsFromAssembly(typeof(Program).Assembly);',
      'builder.Services.AddScoped<IDbConnection>(_ => new SqlConnection(builder.Configuration.GetConnectionString("Main")));',
      'var app = builder.Build();',
      'app.UseMiddleware<ErrorHandlingMiddleware>();',
      'app.Run();',
    ].join('\n'),
  ),
  file(
    'src/Application/Behaviors/ValidationBehavior.cs',
    'public class ValidationBehavior<TRequest, TResponse> : IPipelineBehavior<TRequest, TResponse>\n{\n    public async Task<TResponse> Handle(TRequest request, RequestHandlerDelegate<TResponse> next, CancellationToken ct)\n    {\n        return await next();\n    }\n}\n',
  ),
  file(
    'src/Application/Behaviors/TransactionBehavior.cs',
    'public class TransactionBehavior<TRequest, TResponse> : IPipelineBehavior<TRequest, TResponse>\n{\n    public async Task<TResponse> Handle(TRequest request, RequestHandlerDelegate<TResponse> next, CancellationToken ct)\n    {\n        using var scope = new TransactionScope(TransactionScopeAsyncFlowOption.Enabled);\n        var result = await next();\n        scope.Complete();\n        return result;\n    }\n}\n',
  ),
  file('src/Application/Transfers/ApproveTransferHandler.cs', 'public sealed class ApproveTransferHandler : IRequestHandler<ApproveTransferCommand, Result>\n{\n}\n'),
  file('src/Api/appsettings.json', '{ "FeatureFlags": { "InstantApproval": false } }'),
  file('src/Api/appsettings.Development.json', '{ "Logging": {} }'),
  file('tests/Api.Tests/ProgramTests.cs', 'services.AddScoped<IFoo, Foo>();\nservices.AddScoped<IBar, Bar>();\nservices.AddScoped<IBaz, Baz>();\n'),
];

const conn = (over: Partial<HiddenConnection>): HiddenConnection => ({ kind: 'around', name: 'X', what: 'Does x.', affects: 'everything', paths: [], ...over });

describe('connectionPaths', () => {
  const index = indexRepo(api);

  it('finds the wiring topic in startup code and pipeline behaviors', () => {
    const wiring = index.topics.find((t) => t.id === 'wiring');
    expect(wiring?.hits.map((h) => h.path)).toEqual(expect.arrayContaining(['src/Api/Program.cs', 'src/Application/Behaviors/TransactionBehavior.cs']));
  });

  it('reads the startup file, the behaviors and the main settings, but not tests or local settings', () => {
    const paths = connectionPaths(api, index);
    expect(paths[0]).toBe('src/Api/Program.cs');
    expect(paths).toContain('src/Application/Behaviors/ValidationBehavior.cs');
    expect(paths).toContain('src/Application/Behaviors/TransactionBehavior.cs');
    expect(paths).toContain('src/Api/appsettings.json');
    expect(paths).not.toContain('src/Api/appsettings.Development.json');
    expect(paths.some((p) => p.startsWith('tests/'))).toBe(false);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('keeps to the limit', () => {
    expect(connectionPaths(api, index, 2)).toHaveLength(2);
  });
});

describe('verifyConnections', () => {
  const lookup = (f: string) => api.find((x) => x.path === f)?.text.split('\n');

  it('checks evidence quotes, and drops evidence in files that do not exist', () => {
    const out = verifyConnections(
      [
        conn({ name: 'Transactions', evidence: { file: 'src/Api/Program.cs', line: 1, quote: 'typeof(TransactionBehavior<,>)' } }),
        conn({ name: 'Made up', evidence: { file: 'src/Nope.cs', line: 3, quote: 'nothing' } }),
        conn({ name: 'Gateway', kind: 'outside' }),
      ],
      lookup,
    );
    expect(out[0].evidence).toMatchObject({ line: 4, verified: true });
    expect(out[1].evidence).toBeUndefined();
    expect(out[2]).toMatchObject({ name: 'Gateway' });
  });
});

describe('connectionsText', () => {
  const conns = [
    conn({ name: 'Error middleware', affects: 'every HTTP request' }),
    conn({ name: 'Transaction behavior', affects: 'commands under Application', paths: ['src/Application'], evidence: { file: 'src/Api/Program.cs', line: 4, verified: true } }),
    conn({ name: 'Front-end auth guard', affects: 'pages', paths: ['web/src/pages'] }),
  ];

  it('is empty without connections', () => {
    expect(connectionsText(undefined)).toBe('');
    expect(connectionsText([])).toBe('');
  });

  it('puts the ones aimed at the file first and leaves out ones limited to other code', () => {
    const text = connectionsText(conns, 'src/Application/Transfers/ApproveTransferHandler.cs');
    expect(text.indexOf('Transaction behavior')).toBeLessThan(text.indexOf('Error middleware'));
    expect(text).not.toContain('Front-end auth guard');
    expect(text).toContain('(src/Api/Program.cs:4)');
  });

  it('lists all of them without a file, within the limit', () => {
    expect(connectionsText(conns)).toContain('Front-end auth guard');
    const short = connectionsText(conns, undefined, 120);
    expect(short.split('\n- ').length - 1).toBe(1);
  });

  it('knows which code a connection applies to', () => {
    expect(appliesTo(conns[0], 'anything.ts')).toBe(true);
    expect(appliesTo(conns[1], 'src/Application/X.cs')).toBe(true);
    expect(appliesTo(conns[1], 'src/Api/Program.cs')).toBe(false);
  });
});

describe('normalizing connections and unknowns', () => {
  it('keeps good entries, fixes kinds, and drops evidence on outside services', () => {
    expect(hiddenConnection({ name: 'Auth', what: 'Checks tokens.', kind: 'weird', paths: ['./src/api'] })).toMatchObject({ kind: 'around', affects: 'other code', paths: ['src/api'] });
    expect(hiddenConnection({ name: 'APIM policy', what: 'Rate limits.', kind: 'outside', evidence: { file: 'a.cs', line: 1 } })?.evidence).toBeUndefined();
    expect(hiddenConnection({ name: '', what: 'x' })).toBeUndefined();
  });

  it('drops duplicates and rejects a reply that is not an object', () => {
    const list = connectionList({ connections: [{ name: 'A', what: 'a' }, { name: 'a', what: 'again' }, { name: 'B', what: 'b' }] });
    expect(list.map((c) => c.name)).toEqual(['A', 'B']);
    expect(() => connectionList('nope')).toThrow();
  });

  it('keeps up to 3 distinct, sensible unknowns', () => {
    expect(unknowns(['Is a transaction opened?', 'is a transaction opened?', 'short', 'Which container is used?', 'Where is Result defined?', 'One too many?'])).toEqual([
      'Is a transaction opened?',
      'Which container is used?',
      'Where is Result defined?',
    ]);
    expect(unknowns(undefined)).toEqual([]);
  });
});

describe('prompts', () => {
  const conns = [conn({ name: 'Validation behavior', what: 'Validates commands before handlers run.' })];

  it('asks for hidden connections with evidence', () => {
    const p = connectionsPrompt([{ file: 'src/Api/Program.cs', code: '1| var x = 1;' }], 'Repository overview: test', '', undefined);
    expect(p.user).toContain('"connections"');
    expect(p.user).toContain('### src/Api/Program.cs');
    expect(p.user).toContain('"evidence"');
  });

  it('sends connections with the map context', () => {
    expect(mapContext({ overview: 'o', areas: [], flows: [], connections: conns })).toContain('Validation behavior');
    expect(mapContext({ overview: 'o', areas: [], flows: [] })).not.toContain('Hidden connections');
  });

  it('asks explanations, repo lessons and answers to list unknowns once', () => {
    const e = explainPrompt('line', 'a.cs', '1| x', '', undefined, undefined);
    expect(e.user).toContain('"unknowns"');
    expect(e.user).toContain("don't scatter hedges");
    expect(lessonPrompt({ name: 'Approvals', kind: 'domain', summary: '' }, 'standard', undefined, { general: false, repo: 'r' }).user).toContain('"unknowns"');
    expect(askPrompt('why?', { topic: 't', context: 'c', history: [], lookups: true }, undefined).user).toContain('"unknowns"');
  });

  it('keeps shared lessons free of repo unknowns', () => {
    expect(lessonPrompt({ name: 'LINQ', kind: 'language', summary: '' }, 'standard', undefined, { general: true }).user).not.toContain('"unknowns"');
  });
});
