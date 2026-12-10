import { relations, sql } from 'drizzle-orm';
import { firebirdTable, integer, timestamp, varchar } from 'drizzle-firebird/wasm';

export const authors = firebirdTable('authors', {
	id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
	name: varchar('name', { length: 40 }).notNull().unique(),
});

export const notes = firebirdTable('notes', {
	id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
	authorId: integer('author_id').notNull().references(() => authors.id),
	title: varchar('title', { length: 200 }).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`current_timestamp`),
});

export const authorsRelations = relations(authors, ({ many }) => ({ notes: many(notes) }));
export const notesRelations = relations(notes, ({ one }) => ({
	author: one(authors, { fields: [notes.authorId], references: [authors.id] }),
}));
