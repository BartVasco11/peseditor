import 'server-only';

import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  type SQL,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import {
  user,
  chat,
  type User,
  document,
  type Suggestion,
  suggestion,
  message,
  vote,
  type DBMessage,
  type Chat,
  stream,
} from './schema';
import type { ArtifactKind } from '@/components/artifact';
import { generateUUID } from '../utils';
import { generateHashedPassword } from './utils';
import type { VisibilityType } from '@/components/visibility-selector';
import { ChatSDKError } from '../errors';
import * as mongoQueries from './mongo-queries';

// Optionally, if not using email/pass login, you can
// use the Drizzle adapter for Auth.js / NextAuth
// https://authjs.dev/reference/adapter/drizzle

const databaseUrl =
  (process.env.VERCEL_ENV === 'preview'
    ? (process.env.PES_APP_DATABASE_URL ?? process.env.PES_PRISMA_DATABASE_URL)
    : process.env.PES_APP_DATABASE_URL) ??
  (process.env.NODE_ENV !== 'production'
    ? process.env.POSTGRES_URL
    : undefined);

if (!databaseUrl) {
  throw new Error('PES_APP_DATABASE_URL is required in production');
}

const client = postgres(databaseUrl);
const db = drizzle(client);
const useMongoPreview =
  process.env.VERCEL_ENV === 'preview' &&
  Boolean(process.env.MONGODB_URI) &&
  process.env.PES_USE_MONGO_APP_DB !== 'false';

export async function getUser(email: string): Promise<Array<User>> {
  if (useMongoPreview) return mongoQueries.getUser(email);
  try {
    return await db.select().from(user).where(eq(user.email, email));
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get user by email',
    );
  }
}

export async function createUser(email: string, password: string) {
  if (useMongoPreview) return mongoQueries.createUser(email, password);
  const hashedPassword = generateHashedPassword(password);

  try {
    return await db.insert(user).values({ email, password: hashedPassword });
  } catch (error) {
    throw new ChatSDKError('bad_request:database', 'Failed to create user');
  }
}

export async function createGuestUser() {
  if (useMongoPreview) return mongoQueries.createGuestUser();
  const email = `guest-${Date.now()}`;
  const password = generateHashedPassword(generateUUID());

  try {
    return await db.insert(user).values({ email, password }).returning({
      id: user.id,
      email: user.email,
    });
  } catch (error) {
    const dbError = error as { code?: string; message?: string };
    console.error('createGuestUser database insert failed', {
      code: dbError?.code,
      message: dbError?.message,
    });

    // A Neon quota lock must not prevent access to stateless integration pages.
    // This temporary identity is intentionally not persisted; database-backed
    // chat operations still require the application database to be available.
    if (dbError?.code === '53000') {
      const fallbackId = generateUUID();
      const fallbackEmail = `guest-${Date.now()}-${fallbackId.slice(0, 8)}`;
      console.warn(
        'createGuestUser issued an ephemeral session because the database quota is exhausted',
      );
      return [{ id: fallbackId, email: fallbackEmail }];
    }

    throw new ChatSDKError(
      'bad_request:database',
      'Failed to create guest user',
    );
  }
}

export async function saveChat({
  id,
  userId,
  title,
  visibility,
}: {
  id: string;
  userId: string;
  title: string;
  visibility: VisibilityType;
}) {
  if (useMongoPreview)
    return mongoQueries.saveChat({ id, userId, title, visibility });
  try {
    return await db.insert(chat).values({
      id,
      createdAt: new Date(),
      userId,
      title,
      visibility,
    });
  } catch (error) {
    throw new ChatSDKError('bad_request:database', 'Failed to save chat');
  }
}

export async function deleteChatById({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.deleteChatById({ id });
  try {
    await db.delete(vote).where(eq(vote.chatId, id));
    await db.delete(message).where(eq(message.chatId, id));
    await db.delete(stream).where(eq(stream.chatId, id));

    const [chatsDeleted] = await db
      .delete(chat)
      .where(eq(chat.id, id))
      .returning();
    return chatsDeleted;
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to delete chat by id',
    );
  }
}

export async function getChatsByUserId({
  id,
  limit,
  startingAfter,
  endingBefore,
}: {
  id: string;
  limit: number;
  startingAfter: string | null;
  endingBefore: string | null;
}) {
  if (useMongoPreview)
    return mongoQueries.getChatsByUserId({
      id,
      limit,
      startingAfter,
      endingBefore,
    });
  try {
    const extendedLimit = limit + 1;

    const query = (whereCondition?: SQL<any>) =>
      db
        .select()
        .from(chat)
        .where(
          whereCondition
            ? and(whereCondition, eq(chat.userId, id))
            : eq(chat.userId, id),
        )
        .orderBy(desc(chat.createdAt))
        .limit(extendedLimit);

    let filteredChats: Array<Chat> = [];

    if (startingAfter) {
      const [selectedChat] = await db
        .select()
        .from(chat)
        .where(eq(chat.id, startingAfter))
        .limit(1);

      if (!selectedChat) {
        throw new ChatSDKError(
          'not_found:database',
          `Chat with id ${startingAfter} not found`,
        );
      }

      filteredChats = await query(gt(chat.createdAt, selectedChat.createdAt));
    } else if (endingBefore) {
      const [selectedChat] = await db
        .select()
        .from(chat)
        .where(eq(chat.id, endingBefore))
        .limit(1);

      if (!selectedChat) {
        throw new ChatSDKError(
          'not_found:database',
          `Chat with id ${endingBefore} not found`,
        );
      }

      filteredChats = await query(lt(chat.createdAt, selectedChat.createdAt));
    } else {
      filteredChats = await query();
    }

    const hasMore = filteredChats.length > limit;

    return {
      chats: hasMore ? filteredChats.slice(0, limit) : filteredChats,
      hasMore,
    };
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get chats by user id',
    );
  }
}

export async function getChatById({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.getChatById({ id });
  try {
    const [selectedChat] = await db.select().from(chat).where(eq(chat.id, id));
    return selectedChat;
  } catch (error) {
    throw new ChatSDKError('bad_request:database', 'Failed to get chat by id');
  }
}

export async function saveMessages({
  messages,
}: {
  messages: Array<DBMessage>;
}) {
  if (useMongoPreview) return mongoQueries.saveMessages({ messages });
  try {
    return await db.insert(message).values(messages);
  } catch (error) {
    // Log PostgreSQL diagnostics without logging message contents or user data.
    const dbError = error as {
      code?: string;
      constraint_name?: string;
      table_name?: string;
      column_name?: string;
      severity?: string;
    };
    console.error('saveMessages database insert failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      code: dbError?.code,
      constraint: dbError?.constraint_name,
      table: dbError?.table_name,
      column: dbError?.column_name,
      severity: dbError?.severity,
    });
    throw new ChatSDKError('bad_request:database', 'Failed to save messages');
  }
}

export async function getMessagesByChatId({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.getMessagesByChatId({ id });
  try {
    return await db
      .select()
      .from(message)
      .where(eq(message.chatId, id))
      .orderBy(asc(message.createdAt));
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get messages by chat id',
    );
  }
}

export async function voteMessage({
  chatId,
  messageId,
  type,
}: {
  chatId: string;
  messageId: string;
  type: 'up' | 'down';
}) {
  if (useMongoPreview)
    return mongoQueries.voteMessage({ chatId, messageId, type });
  try {
    const [existingVote] = await db
      .select()
      .from(vote)
      .where(and(eq(vote.messageId, messageId)));

    if (existingVote) {
      return await db
        .update(vote)
        .set({ isUpvoted: type === 'up' })
        .where(and(eq(vote.messageId, messageId), eq(vote.chatId, chatId)));
    }
    return await db.insert(vote).values({
      chatId,
      messageId,
      isUpvoted: type === 'up',
    });
  } catch (error) {
    throw new ChatSDKError('bad_request:database', 'Failed to vote message');
  }
}

export async function getVotesByChatId({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.getVotesByChatId({ id });
  try {
    return await db.select().from(vote).where(eq(vote.chatId, id));
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get votes by chat id',
    );
  }
}

export async function saveDocument({
  id,
  title,
  kind,
  content,
  userId,
}: {
  id: string;
  title: string;
  kind: ArtifactKind;
  content: string;
  userId: string;
}) {
  if (useMongoPreview)
    return mongoQueries.saveDocument({ id, title, kind, content, userId });
  try {
    return await db
      .insert(document)
      .values({
        id,
        title,
        kind,
        content,
        userId,
        createdAt: new Date(),
      })
      .returning();
  } catch (error) {
    throw new ChatSDKError('bad_request:database', 'Failed to save document');
  }
}

export async function getDocumentsById({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.getDocumentsById({ id });
  try {
    const documents = await db
      .select()
      .from(document)
      .where(eq(document.id, id))
      .orderBy(asc(document.createdAt));

    return documents;
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get documents by id',
    );
  }
}

export async function getDocumentById({ id }: { id: string }): Promise<
  | {
      id: string;
      createdAt: Date;
      title: string;
      content: string | null;
      kind: ArtifactKind;
      userId: string;
    }
  | undefined
> {
  if (useMongoPreview) return mongoQueries.getDocumentById({ id });
  try {
    const [selectedDocument] = await db
      .select()
      .from(document)
      .where(eq(document.id, id))
      .orderBy(desc(document.createdAt));

    return selectedDocument;
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get document by id',
    );
  }
}

export async function deleteDocumentsByIdAfterTimestamp({
  id,
  timestamp,
}: {
  id: string;
  timestamp: Date;
}) {
  if (useMongoPreview)
    return mongoQueries.deleteDocumentsByIdAfterTimestamp({ id, timestamp });
  try {
    await db
      .delete(suggestion)
      .where(
        and(
          eq(suggestion.documentId, id),
          gt(suggestion.documentCreatedAt, timestamp),
        ),
      );

    return await db
      .delete(document)
      .where(and(eq(document.id, id), gt(document.createdAt, timestamp)))
      .returning();
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to delete documents by id after timestamp',
    );
  }
}

export async function saveSuggestions({
  suggestions,
}: {
  suggestions: Array<Suggestion>;
}) {
  if (useMongoPreview) return mongoQueries.saveSuggestions({ suggestions });
  try {
    return await db.insert(suggestion).values(suggestions);
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to save suggestions',
    );
  }
}

export async function getSuggestionsByDocumentId({
  documentId,
}: {
  documentId: string;
}) {
  if (useMongoPreview)
    return mongoQueries.getSuggestionsByDocumentId({ documentId });
  try {
    return await db
      .select()
      .from(suggestion)
      .where(and(eq(suggestion.documentId, documentId)));
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get suggestions by document id',
    );
  }
}

export async function getMessageById({ id }: { id: string }) {
  if (useMongoPreview) return mongoQueries.getMessageById({ id });
  try {
    return await db.select().from(message).where(eq(message.id, id));
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get message by id',
    );
  }
}

export async function deleteMessagesByChatIdAfterTimestamp({
  messageId,
  userId,
}: {
  messageId: string;
  userId: string;
}) {
  if (useMongoPreview)
    return mongoQueries.deleteMessagesByChatIdAfterTimestamp({
      messageId,
      userId,
    });
  try {
    return await db.transaction(async (tx) => {
      // Resolve the selected message and lock its owning chat in one query.
      // A concurrent delete/recreate with a different owner cannot pass this
      // predicate, and the lock prevents the chat row changing before cleanup.
      const [selectedMessage] = await tx
        .select({
          chatId: message.chatId,
          createdAt: message.createdAt,
        })
        .from(message)
        .innerJoin(chat, eq(message.chatId, chat.id))
        .where(and(eq(message.id, messageId), eq(chat.userId, userId)))
        .for('update', { of: chat });

      if (!selectedMessage) {
        throw new ChatSDKError('forbidden:chat');
      }

      const messagesToDelete = await tx
        .select({ id: message.id })
        .from(message)
        .where(
          and(
            eq(message.chatId, selectedMessage.chatId),
            gte(message.createdAt, selectedMessage.createdAt),
          ),
        );

      const messageIds = messagesToDelete.map((item) => item.id);

      if (messageIds.length === 0) {
        return;
      }

      await tx
        .delete(vote)
        .where(
          and(
            eq(vote.chatId, selectedMessage.chatId),
            inArray(vote.messageId, messageIds),
          ),
        );

      return await tx
        .delete(message)
        .where(
          and(
            eq(message.chatId, selectedMessage.chatId),
            inArray(message.id, messageIds),
          ),
        );
    });
  } catch (error) {
    if (error instanceof ChatSDKError) {
      throw error;
    }

    throw new ChatSDKError(
      'bad_request:database',
      'Failed to delete messages by chat id after timestamp',
    );
  }
}

export async function updateChatVisiblityById({
  chatId,
  visibility,
  userId,
}: {
  chatId: string;
  visibility: 'private' | 'public';
  userId: string;
}) {
  if (useMongoPreview)
    return mongoQueries.updateChatVisiblityById({ chatId, visibility, userId });
  try {
    const [updatedChat] = await db
      .update(chat)
      .set({ visibility })
      .where(and(eq(chat.id, chatId), eq(chat.userId, userId)))
      .returning({ id: chat.id });

    if (!updatedChat) {
      throw new ChatSDKError('forbidden:chat');
    }

    return updatedChat;
  } catch (error) {
    if (error instanceof ChatSDKError) {
      throw error;
    }
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to update chat visibility by id',
    );
  }
}

export async function getMessageCountByUserId({
  id,
  differenceInHours,
}: { id: string; differenceInHours: number }) {
  if (useMongoPreview)
    return mongoQueries.getMessageCountByUserId({ id, differenceInHours });
  try {
    const twentyFourHoursAgo = new Date(
      Date.now() - differenceInHours * 60 * 60 * 1000,
    );

    const [stats] = await db
      .select({ count: count(message.id) })
      .from(message)
      .innerJoin(chat, eq(message.chatId, chat.id))
      .where(
        and(
          eq(chat.userId, id),
          gte(message.createdAt, twentyFourHoursAgo),
          eq(message.role, 'user'),
        ),
      )
      .execute();

    return stats?.count ?? 0;
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get message count by user id',
    );
  }
}

export async function createStreamId({
  streamId,
  chatId,
}: {
  streamId: string;
  chatId: string;
}) {
  if (useMongoPreview) return mongoQueries.createStreamId({ streamId, chatId });
  try {
    await db
      .insert(stream)
      .values({ id: streamId, chatId, createdAt: new Date() });
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to create stream id',
    );
  }
}

export async function getStreamIdsByChatId({ chatId }: { chatId: string }) {
  if (useMongoPreview) return mongoQueries.getStreamIdsByChatId({ chatId });
  try {
    const streamIds = await db
      .select({ id: stream.id })
      .from(stream)
      .where(eq(stream.chatId, chatId))
      .orderBy(asc(stream.createdAt))
      .execute();

    return streamIds.map(({ id }) => id);
  } catch (error) {
    throw new ChatSDKError(
      'bad_request:database',
      'Failed to get stream ids by chat id',
    );
  }
}
