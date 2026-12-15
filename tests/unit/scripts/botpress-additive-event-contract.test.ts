import { describe, expect, it } from 'vitest';

import {
  buildBotpressAdditiveEventUpdate,
  inspectBotpressPreservedMessageTagContract,
  inspectBotpressPreservedPublicationContracts,
  inspectBotpressPreservedStateContract,
  inspectBotpressRemoteCode,
  normalizeBotpressConfigurationForComparison,
  planBotpressAdditiveConversationTagPatch,
  planBotpressAdditiveEventPatch,
  planBotpressReviewedActionPatch,
  planBotpressReviewedConfigurationUpdate,
} from '../../../scripts/lib/botpress-additive-event-contract.mjs';

const commercialFollowupEvent = {
  description: 'Durable objection follow-up or authorized course-bonus review.',
  schema: {
    type: 'object',
    properties: {
      followup_id: {
        type: 'string',
        format: 'uuid',
        pattern: '^[0-9a-fA-F]{8}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{12}$',
      },
    },
    required: ['followup_id'],
    additionalProperties: false,
  },
};

const existingEvents = {
  workflowSchedule: {
    description: 'Built-in scheduler event.',
    schema: { type: 'object', additionalProperties: false },
  },
  studyxPostSale: {
    description: 'Existing StudyX post-sale event.',
    schema: {
      type: 'object',
      properties: { notification_id: { type: 'string' } },
      required: ['notification_id'],
      additionalProperties: false,
    },
  },
};

const commercialFollowupTriggerTag = {
  title: 'Trigger: onStudyxCommercialFollowup',
  description: 'Subscribe to events from trigger "onStudyxCommercialFollowup" (use "*" for all events or specific values)',
};

const existingConfiguration = {
  data: {
    automationEnabled: true,
    apiBaseUrl: 'https://backend.example',
  },
  schema: {
    type: 'object',
    properties: {
      automationEnabled: { type: 'boolean', default: false },
      apiBaseUrl: { type: 'string', default: 'http://localhost:3000' },
    },
    required: [],
    additionalProperties: false,
  },
};

const commercialPlanningProperty = { type: 'boolean', default: false };
const legacyCommercialPlanningProperty = { type: 'boolean', default: true };
const generatedConfiguration = {
  schema: {
    ...existingConfiguration.schema,
    properties: {
      ...existingConfiguration.schema.properties,
      agentACommercialPlanningEnabled: commercialPlanningProperty,
    },
  },
};

describe('Botpress additive event publication contract', () => {
  it('preserves only the exact Botpress states inherited by the admissions workspace', () => {
    const generatedStates = {
      conversation: { type: 'conversation', schema: { type: 'object' } },
      userState: { type: 'user', schema: { type: 'object' } },
    };
    const inheritedStates = {
      conversationIdle120000: { type: 'conversation', schema: { type: 'object' } },
      conversationIdle300000: { type: 'conversation', schema: { type: 'object' } },
      playbookState: { type: 'conversation', schema: { type: 'object' } },
      viberReadiness: { type: 'conversation', schema: { type: 'object' } },
    };

    expect(inspectBotpressPreservedStateContract({
      remoteStates: { ...generatedStates, ...inheritedStates },
      generatedStates,
    })).toEqual({ remoteOnlyKeys: Object.keys(inheritedStates).sort() });

    expect(() => inspectBotpressPreservedStateContract({
      remoteStates: { ...generatedStates, unexpectedState: { type: 'bot' } },
      generatedStates,
    })).toThrow('CONTRACT_KEYS_CHANGED:states:remote_only=unexpectedState');

    expect(() => inspectBotpressPreservedStateContract({
      remoteStates: { conversation: generatedStates.conversation },
      generatedStates,
    })).toThrow('CONTRACT_KEYS_CHANGED:states:generated_only=userState');

    expect(() => inspectBotpressPreservedStateContract({
      remoteStates: {
        ...generatedStates,
        conversation: { ...generatedStates.conversation, type: 'bot' },
      },
      generatedStates,
    })).toThrow('CONTRACT_CHANGED:states.conversation');
  });

  it('preserves only the reviewed remote actions and message tag inherited by the admissions workspace', () => {
    const generatedActions = {
      analyzeImage: { input: { schema: { type: 'object' } } },
      ingestTurn: { input: { schema: { type: 'object' } } },
    };
    const remoteOnlyActions = Object.fromEntries([
      'addWebsitePageToDraft',
      'generateQuestionsFromConversations',
      'runtimeHealth',
      'startSimulationBatch',
      'syncWebsiteKnowledge',
    ].map((key) => [key, { input: { schema: { type: 'object' } } }]));
    expect(planBotpressReviewedActionPatch({
      remoteActions: { ...generatedActions, ...remoteOnlyActions },
      generatedActions,
    })).toEqual({});
    expect(() => planBotpressReviewedActionPatch({
      remoteActions: { ...generatedActions, unexpectedAction: {} },
      generatedActions,
    })).toThrow('CONTRACT_KEYS_CHANGED:actions:remote_only=unexpectedAction');
    expect(() => planBotpressReviewedActionPatch({
      remoteActions: { analyzeImage: generatedActions.analyzeImage },
      generatedActions,
    })).toThrow('CONTRACT_KEYS_CHANGED:actions:generated_only=ingestTurn');
    expect(() => planBotpressReviewedActionPatch({
      remoteActions: {
        ...generatedActions,
        analyzeImage: { input: { schema: { type: 'string' } } },
      },
      generatedActions,
    })).toThrow('CONTRACT_CHANGED:actions.analyzeImage');

    const generatedTags = { studyxTraceId: { title: 'Trace' } };
    expect(inspectBotpressPreservedMessageTagContract({
      remoteTags: { ...generatedTags, playbook: { title: 'Playbook' } },
      generatedTags,
    })).toEqual({ remoteOnlyKeys: ['playbook'] });
    expect(() => inspectBotpressPreservedMessageTagContract({
      remoteTags: { ...generatedTags, unexpected: { title: 'No' } },
      generatedTags,
    })).toThrow('CONTRACT_KEYS_CHANGED:message.tags:remote_only=unexpected');
  });

  it('detects any mutation of preserved contracts after publication', () => {
    const before = {
      actions: { analyzeImage: { input: 'same' }, runtimeHealth: { input: 'preserve' } },
      states: { conversation: { type: 'conversation' }, viberReadiness: { type: 'conversation' } },
      recurringEvents: {},
      events: { existing: { schema: {} } },
      message: { tags: { playbook: { title: 'Playbook' } } },
      user: { tags: {} },
      conversation: { tags: { existing: { title: 'Existing' } } },
    };
    const patches = {
      actionPatch: { reportDelivery: { input: 'reviewed' } },
      eventPatch: { followup: { schema: {} } },
      conversationTagPatch: { title: { title: 'Conversation title' } },
    };
    const after = {
      ...before,
      actions: { ...before.actions, ...patches.actionPatch },
      events: { ...before.events, ...patches.eventPatch },
      conversation: { tags: { ...before.conversation.tags, ...patches.conversationTagPatch } },
    };
    expect(inspectBotpressPreservedPublicationContracts({ before, after, ...patches })).toBe(true);
    expect(inspectBotpressPreservedPublicationContracts({
      before,
      after: {
        ...after,
        actions: { ...after.actions, runtimeHealth: { input: 'mutated' } },
      },
      ...patches,
    })).toBe(false);
  });

  it('compares configuration after Botpress applies schema defaults and drops legacy data', () => {
    expect(normalizeBotpressConfigurationForComparison({
      data: {
        apiBaseUrl: 'https://backend.example',
        agentACommercialPlanningEnabled: false,
        models: { autonomous: ['legacy'] },
      },
      schema: {
        type: 'object',
        properties: {
          apiBaseUrl: { type: 'string', default: 'http://localhost:3000' },
          agentACommercialPlanningEnabled: { type: 'boolean', default: false },
          geminiTranscriptionModel: { type: 'string', default: '' },
          optionalWithoutDefault: { type: 'string' },
        },
      },
    })).toEqual({
      data: {
        apiBaseUrl: 'https://backend.example',
        agentACommercialPlanningEnabled: false,
        geminiTranscriptionModel: '',
      },
      schema: {
        type: 'object',
        properties: {
          apiBaseUrl: { type: 'string', default: 'http://localhost:3000' },
          agentACommercialPlanningEnabled: { type: 'boolean', default: false },
          geminiTranscriptionModel: { type: 'string', default: '' },
          optionalWithoutDefault: { type: 'string' },
        },
      },
    });
  });

  it('permits only the reviewed commercial follow-up event as an additive patch', () => {
    const patch = planBotpressAdditiveEventPatch({
      remoteEvents: existingEvents,
      generatedEvents: {
        ...existingEvents,
        studyxCommercialFollowup: commercialFollowupEvent,
      },
    });

    expect(patch).toEqual({
      studyxCommercialFollowup: commercialFollowupEvent,
    });
  });

  it('is idempotent when the reviewed event already exists unchanged', () => {
    const events = {
      ...existingEvents,
      studyxCommercialFollowup: commercialFollowupEvent,
    };

    expect(
      planBotpressAdditiveEventPatch({
        remoteEvents: events,
        generatedEvents: events,
      }),
    ).toEqual({});
  });

  it('treats Botpress empty event attributes as equivalent to an omitted field', () => {
    expect(
      planBotpressAdditiveEventPatch({
        remoteEvents: {
          studyxPostSale: {
            ...existingEvents.studyxPostSale,
            attributes: {},
          },
        },
        generatedEvents: {
          studyxPostSale: existingEvents.studyxPostSale,
        },
      }),
    ).toEqual({});
  });

  it('rejects any unreviewed additive event', () => {
    expect(() =>
      planBotpressAdditiveEventPatch({
        remoteEvents: existingEvents,
        generatedEvents: {
          ...existingEvents,
          unexpectedEvent: commercialFollowupEvent,
        },
      }),
    ).toThrow('CONTRACT_KEYS_CHANGED:events');
  });

  it('rejects removal or modification of an existing event', () => {
    expect(() =>
      planBotpressAdditiveEventPatch({
        remoteEvents: existingEvents,
        generatedEvents: { workflowSchedule: existingEvents.workflowSchedule },
      }),
    ).toThrow('CONTRACT_KEYS_CHANGED:events');

    expect(() =>
      planBotpressAdditiveEventPatch({
        remoteEvents: existingEvents,
        generatedEvents: {
          ...existingEvents,
          studyxPostSale: {
            ...existingEvents.studyxPostSale,
            description: 'Changed remotely visible contract.',
          },
        },
      }),
    ).toThrow('CONTRACT_CHANGED:events.studyxPostSale');
  });

  it('permits only the ADK-generated tag for the reviewed commercial follow-up trigger', () => {
    const existingTags = {
      status: { title: 'Conversation status' },
    };

    expect(
      planBotpressAdditiveConversationTagPatch({
        remoteTags: existingTags,
        generatedTags: {
          ...existingTags,
          triggerE5F2C: commercialFollowupTriggerTag,
        },
      }),
    ).toEqual({ triggerE5F2C: commercialFollowupTriggerTag });

    expect(() =>
      planBotpressAdditiveConversationTagPatch({
        remoteTags: existingTags,
        generatedTags: {
          ...existingTags,
          unexpectedTag: commercialFollowupTriggerTag,
        },
      }),
    ).toThrow('CONTRACT_KEYS_CHANGED:conversation.tags');
  });

  it('permits the exact Botpress runtime title tag as an additive contract', () => {
    const runtimeTitleTag = {
      title: 'Conversation title',
      description: 'Auto-generated by the Botpress runtime.',
    };
    const existingTags = {
      status: { title: 'Conversation status' },
      triggerE5F2C: commercialFollowupTriggerTag,
    };

    expect(planBotpressAdditiveConversationTagPatch({
      remoteTags: existingTags,
      generatedTags: { ...existingTags, title: runtimeTitleTag },
    })).toEqual({ title: runtimeTitleTag });
    expect(buildBotpressAdditiveEventUpdate({
      botId: 'bot_123',
      code: 'compiled-code',
      eventPatch: {},
      conversationTagPatch: { title: runtimeTitleTag },
    })).toEqual({
      id: 'bot_123',
      code: 'compiled-code',
      conversation: { tags: { title: runtimeTitleTag } },
    });

    expect(() => planBotpressAdditiveConversationTagPatch({
      remoteTags: existingTags,
      generatedTags: { ...existingTags, title: { ...runtimeTitleTag, title: 'Changed' } },
    })).toThrow('CONTRACT_CHANGED:conversation.tags.title');
  });

  it('preserves only the reviewed conversation tags inherited by the admissions workspace', () => {
    const runtimeTitleTag = {
      title: 'Conversation title',
      description: 'Auto-generated by the Botpress runtime.',
    };
    const shared = { status: { title: 'Conversation status' } };
    const remoteOnly = {
      preview: { title: 'Preview' },
      previewAccountId: { title: 'Preview account' },
      version: { title: 'Version' },
    };
    expect(planBotpressAdditiveConversationTagPatch({
      remoteTags: { ...shared, ...remoteOnly },
      generatedTags: { ...shared, title: runtimeTitleTag },
    })).toEqual({ title: runtimeTitleTag });
    expect(() => planBotpressAdditiveConversationTagPatch({
      remoteTags: { ...shared, unexpected: { title: 'Unexpected' } },
      generatedTags: shared,
    })).toThrow('CONTRACT_KEYS_CHANGED:conversation.tags');
  });

  it('builds a narrow update without dependency, configuration, secret, or null fields', () => {
    const update = buildBotpressAdditiveEventUpdate({
      botId: 'bot_123',
      code: 'compiled-code',
      eventPatch: { studyxCommercialFollowup: commercialFollowupEvent },
      conversationTagPatch: { triggerE5F2C: commercialFollowupTriggerTag },
    });

    expect(update).toEqual({
      id: 'bot_123',
      code: 'compiled-code',
      events: { studyxCommercialFollowup: commercialFollowupEvent },
      conversation: { tags: { triggerE5F2C: commercialFollowupTriggerTag } },
    });
    expect(JSON.stringify(update)).not.toContain('null');
  });

  it('permits only the reviewed commercial-planning configuration addition and preserves all remote data', () => {
    const plan = planBotpressReviewedConfigurationUpdate({
      remoteConfiguration: existingConfiguration,
      generatedConfiguration,
    });

    expect(plan).toEqual({
      changed: true,
      configuration: {
        data: {
          ...existingConfiguration.data,
          agentACommercialPlanningEnabled: false,
        },
        schema: generatedConfiguration.schema,
      },
    });

    const update = buildBotpressAdditiveEventUpdate({
      botId: 'bot_123',
      code: 'compiled-code',
      eventPatch: {},
      configurationPlan: plan,
    });
    expect(update).toEqual({
      id: 'bot_123',
      code: 'compiled-code',
      configuration: plan.configuration,
    });
    expect(update).not.toHaveProperty('integrations');
    expect(update).not.toHaveProperty('plugins');
    expect(update).not.toHaveProperty('secrets');
  });

  it('is idempotent when the reviewed configuration and the default (false) value already exist', () => {
    const remoteConfiguration = {
      data: {
        ...existingConfiguration.data,
        agentACommercialPlanningEnabled: false,
      },
      schema: generatedConfiguration.schema,
    };
    const plan = planBotpressReviewedConfigurationUpdate({
      remoteConfiguration,
      generatedConfiguration,
    });

    expect(plan).toEqual({ changed: false, configuration: remoteConfiguration });
    expect(buildBotpressAdditiveEventUpdate({
      botId: 'bot_123', code: 'compiled-code', eventPatch: {}, configurationPlan: plan,
    })).toEqual({ id: 'bot_123', code: 'compiled-code' });
  });

  it('adds the default (false) data value when the reviewed schema already exists without a stored value', () => {
    expect(planBotpressReviewedConfigurationUpdate({
      remoteConfiguration: {
        data: existingConfiguration.data,
        schema: generatedConfiguration.schema,
      },
      generatedConfiguration,
    })).toMatchObject({
      changed: true,
      configuration: { data: { agentACommercialPlanningEnabled: false } },
    });
  });

  it('turns OFF a planner left ON by the previously reviewed default:true contract (owner 2026-11-09)', () => {
    const plan = planBotpressReviewedConfigurationUpdate({
      remoteConfiguration: {
        data: { ...existingConfiguration.data, agentACommercialPlanningEnabled: true },
        schema: { ...generatedConfiguration.schema, properties: {
          ...generatedConfiguration.schema.properties, agentACommercialPlanningEnabled: legacyCommercialPlanningProperty } },
      },
      generatedConfiguration,
    });
    expect(plan).toEqual({
      changed: true,
      configuration: {
        data: { ...existingConfiguration.data, agentACommercialPlanningEnabled: false },
        schema: generatedConfiguration.schema,
      },
    });
    expect(buildBotpressAdditiveEventUpdate({
      botId: 'bot_123', code: 'compiled-code', eventPatch: {}, configurationPlan: plan,
    })).toEqual({ id: 'bot_123', code: 'compiled-code', configuration: plan.configuration });
  });

  it('keeps an explicit owner flip to true once the current default:false contract is stored', () => {
    const remoteConfiguration = {
      data: { ...existingConfiguration.data, agentACommercialPlanningEnabled: true },
      schema: generatedConfiguration.schema,
    };
    expect(planBotpressReviewedConfigurationUpdate({ remoteConfiguration, generatedConfiguration }))
      .toEqual({ changed: false, configuration: remoteConfiguration });
  });

  it.each([
    ['stored non-boolean', {
      remoteConfiguration: {
        data: { ...existingConfiguration.data, agentACommercialPlanningEnabled: 'true' },
        schema: generatedConfiguration.schema,
      },
      generatedConfiguration,
    }],
    ['wrong reviewed property type', {
      remoteConfiguration: existingConfiguration,
      generatedConfiguration: {
        schema: {
          ...generatedConfiguration.schema,
          properties: {
            ...generatedConfiguration.schema.properties,
            agentACommercialPlanningEnabled: { type: 'string', default: true },
          },
        },
      },
    }],
    ['unreviewed additional property', {
      remoteConfiguration: existingConfiguration,
      generatedConfiguration: {
        schema: {
          ...generatedConfiguration.schema,
          properties: {
            ...generatedConfiguration.schema.properties,
            anotherFlag: { type: 'boolean', default: true },
          },
        },
      },
    }],
    ['changed existing property', {
      remoteConfiguration: existingConfiguration,
      generatedConfiguration: {
        schema: {
          ...generatedConfiguration.schema,
          properties: {
            ...generatedConfiguration.schema.properties,
            automationEnabled: { type: 'boolean', default: true },
          },
        },
      },
    }],
    ['changed required list', {
      remoteConfiguration: existingConfiguration,
      generatedConfiguration: {
        schema: { ...generatedConfiguration.schema, required: ['agentACommercialPlanningEnabled'] },
      },
    }],
  ])('rejects an unsafe configuration delta: %s', (_label, input) => {
    expect(() => planBotpressReviewedConfigurationUpdate(input)).toThrow();
  });

  it('reports unavailable instead of claiming a match when Botpress omits remote code', () => {
    expect(inspectBotpressRemoteCode({
      remoteCode: undefined,
      expectedSha256: 'expected-sha',
    })).toEqual({
      status: 'unavailable',
      type: 'undefined',
      byteLength: null,
      matches: null,
    });
  });

  it('verifies the byte length and hash when Botpress returns remote code', () => {
    expect(inspectBotpressRemoteCode({
      remoteCode: 'compiled-code',
      expectedSha256: '617dffca7824a53078ab80ddf2dd9f83394baf98d5a774810e17a6e3010402a2',
    })).toEqual({
      status: 'verified',
      type: 'string',
      byteLength: 13,
      matches: true,
    });
  });
});

// Redacted contract-only snapshot from the 2026-12-15 live GET; no bot
// configuration, credentials, identifiers or customer data are retained.
const postSaleUuid = {
  type: 'string', format: 'uuid',
  pattern: '^[0-9a-fA-F]{8}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{4}\\b-[0-9a-fA-F]{12}$',
};
type PostSaleEvent = {
  description: string;
  schema: { type: string; properties: Record<string, { type: string; format?: string; pattern?: string }>;
    required: string[]; additionalProperties: boolean };
  attributes?: Record<string, unknown>;
};
const observedPostSale: PostSaleEvent = {
  description: 'Verified payment/enrollment follow-up, claimed from StudyX backend.',
  schema: { type:'object',properties:{notification_id:{...postSaleUuid}},required:['notification_id'],additionalProperties:false },
  attributes: {},
};
// Exact output of ADK 2.0.8 prepareCreateBotBody for the reviewed generated
// definition: dispatch_token is optional, with the same UUID format/pattern.
const candidatePostSale: PostSaleEvent = {
  description: observedPostSale.description,
  schema: { type:'object',properties:{notification_id:{...postSaleUuid},dispatch_token:{...postSaleUuid}},
    required:['notification_id'],additionalProperties:false },
};
const postSaleOnly = (event: PostSaleEvent) => ({studyxPostSale:event});

describe('reviewed optional post-sale dispatch token transition', () => {
  it('plans only the observed legacy-to-candidate transition and preserves an unrelated event', () => {
    const remote={...existingEvents,...postSaleOnly(observedPostSale)};
    const generated={...existingEvents,...postSaleOnly(candidatePostSale)};
    expect(planBotpressAdditiveEventPatch({remoteEvents:remote,generatedEvents:generated})).toEqual(postSaleOnly(candidatePostSale));
    expect(buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:postSaleOnly(candidatePostSale)}))
      .toEqual({id:'bot_123',code:'compiled-code',events:postSaleOnly(candidatePostSale)});
  });

  it('is idempotent for the exact candidate, including empty top-level Botpress attributes', () => {
    expect(planBotpressAdditiveEventPatch({remoteEvents:postSaleOnly({...candidatePostSale,attributes:{}}),
      generatedEvents:postSaleOnly(candidatePostSale)})).toEqual({});
    expect(buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:{}}))
      .toEqual({id:'bot_123',code:'compiled-code'});
  });

  it('emits both exact event patches and preserves the merged publication contracts', () => {
    const before={events:{...existingEvents,...postSaleOnly(observedPostSale)},states:{keep:{type:'bot'}},actions:{keep:{input:{}}}};
    const generated={...before.events,...postSaleOnly(candidatePostSale),studyxCommercialFollowup:commercialFollowupEvent};
    const patch=planBotpressAdditiveEventPatch({remoteEvents:before.events,generatedEvents:generated});
    expect(patch).toEqual({...postSaleOnly(candidatePostSale),studyxCommercialFollowup:commercialFollowupEvent});
    expect(buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:patch}))
      .toEqual({id:'bot_123',code:'compiled-code',events:patch});
    const after={...before,events:{...before.events,...patch}};
    expect(inspectBotpressPreservedPublicationContracts({before,after,eventPatch:patch})).toBe(true);
    expect(inspectBotpressPreservedPublicationContracts({before,after:{...after,events:{...after.events,
      studyxPostSale:{...candidatePostSale,description:'Unexpected'}}},eventPatch:patch})).toBe(false);
    expect(planBotpressAdditiveEventPatch({remoteEvents:after.events,generatedEvents:generated})).toEqual({});
  });

  const commonMutations: Array<[string,(event:PostSaleEvent)=>void]> = [
    ['notification type',e=>{e.schema.properties.notification_id.type='number';}],
    ['notification pattern',e=>{e.schema.properties.notification_id.pattern='.*';}],
    ['notification format',e=>{e.schema.properties.notification_id.format='text';}],
    ['notification removed',e=>{delete e.schema.properties.notification_id;}],
    ['description',e=>{e.description='Unreviewed';}],
    ['attributes',e=>{e.attributes={unreviewed:true};}],
    ['non-object attributes',e=>{Object.assign(e,{attributes:[]});}],
    ['required',e=>{e.schema.required=[];}],
    ['additional properties',e=>{e.schema.additionalProperties=true;}],
    ['extra property',e=>{e.schema.properties.unreviewed={type:'string'};}],
    ['nested empty attributes',e=>{Object.assign(e.schema,{attributes:{}});}],
  ];
  const tokenMutations: Array<[string,(event:PostSaleEvent)=>void]> = [
    ['token required',e=>{e.schema.required.push('dispatch_token');}],
    ['token type',e=>{e.schema.properties.dispatch_token.type='number';}],
    ['token pattern',e=>{e.schema.properties.dispatch_token.pattern='.*';}],
    ['token format',e=>{e.schema.properties.dispatch_token.format='text';}],
    ['token pattern omitted',e=>{delete e.schema.properties.dispatch_token.pattern;}],
  ];
  it.each([...commonMutations,...tokenMutations])('rejects candidate drift in planner and builder: %s',(_label,mutate)=>{
    const candidate=structuredClone(candidatePostSale);mutate(candidate);
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:postSaleOnly(observedPostSale),generatedEvents:postSaleOnly(candidate)})).toThrow();
    expect(()=>buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:postSaleOnly(candidate)})).toThrow();
    expect(()=>buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:{
      ...postSaleOnly(candidate),studyxCommercialFollowup:commercialFollowupEvent}})).toThrow();
  });
  it.each(commonMutations)('rejects an unreviewed remote origin: %s',(_label,mutate)=>{
    const remote=structuredClone(observedPostSale);mutate(remote);
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:postSaleOnly(remote),generatedEvents:postSaleOnly(candidatePostSale)})).toThrow();
  });
  it('does not let the post-sale exception widen the simultaneous follow-up patch',()=>{
    const changed={...commercialFollowupEvent,schema:{...commercialFollowupEvent.schema,required:[]}};
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:postSaleOnly(observedPostSale),generatedEvents:{
      ...postSaleOnly(candidatePostSale),studyxCommercialFollowup:changed}})).toThrow('CONTRACT_CHANGED:events.studyxCommercialFollowup');
    expect(()=>buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:{
      ...postSaleOnly(candidatePostSale),studyxCommercialFollowup:changed}})).toThrow('CONTRACT_CHANGED:events.studyxCommercialFollowup');
  });
  it('rejects reverse migration, new post-sale events, unknown events, and unrelated simultaneous changes',()=>{
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:postSaleOnly(candidatePostSale),generatedEvents:postSaleOnly(observedPostSale)})).toThrow();
    expect(()=>buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:postSaleOnly(observedPostSale)})).toThrow();
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:{},generatedEvents:postSaleOnly(candidatePostSale)})).toThrow();
    expect(()=>buildBotpressAdditiveEventUpdate({botId:'bot_123',code:'compiled-code',eventPatch:{
      ...postSaleOnly(candidatePostSale),studyxCommercialFollowup:commercialFollowupEvent,unexpected:commercialFollowupEvent}})).toThrow();
    expect(()=>planBotpressAdditiveEventPatch({remoteEvents:{...existingEvents,...postSaleOnly(observedPostSale)},generatedEvents:{
      ...existingEvents,...postSaleOnly(candidatePostSale),workflowSchedule:{description:'Changed',schema:{}}}})).toThrow();
  });
});
