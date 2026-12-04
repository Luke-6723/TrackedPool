import pg from "pg";

/**
 * Serializes a comment value as the sqlcommenter spec does: URL-encode, then escape `'`,
 * so no value can end the quoted value or the comment early.
 */
function serializeValue(value: string): string {
  return `'${encodeURIComponent(value).replace(/'/g, "\\'")}'`;
}

/**
 * A wrapper around pg.Pool that automatically adds tracking comments to SQL queries
 * Comments include: function name, file path, line number, and column number
 * Example format in SQL: slash-star file='.%2FfilePath%3AlineNumber%3AcolumnNumber',func_name='functionName' star-slash
 */
export class TrackedPool extends pg.Pool {
  // pg prepares a named query once per connection, and rejects the same name with a
  // different text ("Prepared statements must be unique"). A named query therefore
  // keeps the text it got on first use, whichever function sends it later.
  private namedQueryTexts = new Map<string, string>();

  /**
   * Adds tracking comment to SQL query
   * @param sql The SQL query string
   * @param callSite Stack trace entry containing caller information
   * @returns SQL query with tracking comment appended, before any trailing semicolon
   */
  private addTrackingComment(sql: string, callSite?: NodeJS.CallSite): string {
    if (!callSite) {
      return sql;
    }

    // The comment goes before a trailing semicolon: after it, Postgres records the
    // statement without the comment.
    const trimmed = sql.trim();
    const endsWithSemicolon = trimmed.endsWith(";");
    const statement = endsWithSemicolon ? trimmed.slice(0, -1).trimEnd() : trimmed;

    // Check if SQL already has a tracking comment (to prevent duplicates)
    if (statement.endsWith("*/") && statement.includes("/*file='")) {
      return sql;
    }

    const functionName = callSite.getFunctionName() || callSite.getMethodName() || "anonymous";
    const fileName = callSite.getFileName() || "unknown";
    const lineNumber = callSite.getLineNumber() || 0;
    const columnNumber = callSite.getColumnNumber() || 0;

    // Extract relative path from file name (remove workspace path prefix and node_modules)
    let relativePath = fileName;
    
    // First, try to match workspace folders
    const workspaceMatch = fileName.match(/\/(sdk|bot|api|web|interactions|moderation|servers)\/(.+)$/);
    if (workspaceMatch) {
      relativePath = `${workspaceMatch[1]}/${workspaceMatch[2]}`;
    } else if (fileName.includes("node_modules")) {
      // If it's from node_modules, just show the package name
      const nodeModulesMatch = fileName.match(/node_modules\/(@[^/]+\/[^/]+|[^/]+)/);
      if (nodeModulesMatch) {
        relativePath = `[${nodeModulesMatch[1]}]`;
      } else {
        relativePath = "[node_modules]";
      }
    } else {
      // Fallback: just use the filename without full path
      relativePath = fileName.split("/").pop() || fileName;
    }

    const filePath = `./${relativePath}:${lineNumber}:${columnNumber}`;
    const comment = `/*file=${serializeValue(filePath)},func_name=${serializeValue(functionName)}*/`;

    return endsWithSemicolon ? `${statement} ${comment};` : `${statement} ${comment}`;
  }

  /**
   * Adds the tracking comment to a query config object, keeping a named query's text stable
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private trackConfig(config: any, callSite?: NodeJS.CallSite): any {
    if (typeof config.name !== "string" || typeof config.text !== "string") {
      return { ...config, text: this.addTrackingComment(config.text, callSite) };
    }
    const key = `${config.name}\u0000${config.text}`;
    let text = this.namedQueryTexts.get(key);
    if (text === undefined) {
      text = this.addTrackingComment(config.text, callSite);
      this.namedQueryTexts.set(key, text);
    }
    return { ...config, text };
  }

  /**
   * Gets the caller's stack frame (skipping internal wrapper calls)
   * @returns The stack frame of the actual caller
   */
  private getCallerSite(): NodeJS.CallSite | undefined {
    const originalPrepareStackTrace = Error.prepareStackTrace;
    
    try {
      Error.prepareStackTrace = (_, stack) => stack;
      const stack = new Error().stack as unknown as NodeJS.CallSite[];
      
      // Find the first stack frame that's not from this file or pg-pool internals
      const callerFrame = stack.find(frame => {
        const fileName = frame.getFileName();
        if (!fileName) return false;
        
        // Skip our wrapper files
        if (fileName.includes("TrackedPool.ts") || fileName.includes("TrackedPool.js")) {
          return false;
        }
        
        // Skip pg-pool internal files
        if (fileName.includes("pg-pool") || fileName.includes("node_modules/pg/")) {
          return false;
        }
        
        return true;
      });
      
      return callerFrame;
    } finally {
      Error.prepareStackTrace = originalPrepareStackTrace;
    }
  }

  /**
   * Overrides the query method to add tracking comments
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(queryTextOrConfig: any, values?: any, callback?: any): any {
    const callSite = this.getCallerSite();

    // Handle different query signatures
    if (typeof queryTextOrConfig === "string") {
      // Simple query: query(text, values?, callback?)
      const trackedQuery = this.addTrackingComment(queryTextOrConfig, callSite);
      return super.query(trackedQuery, values, callback);
    } else if (queryTextOrConfig && typeof queryTextOrConfig === "object") {
      // Query config object: query({ text, values, ... })
      return super.query(this.trackConfig(queryTextOrConfig, callSite), values, callback);
    }

    // Fallback to original behavior
    return super.query(queryTextOrConfig, values, callback);
  }

  /**
   * Overrides the connect method to return a tracked client
   */
  connect(): Promise<pg.PoolClient>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connect(callback: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: any) => void) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connect(callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: any) => void) => void): Promise<pg.PoolClient> | void {
    if (callback) {
      // Callback-based signature
      return super.connect((err, client, done) => {
        if (err || !client) {
          return callback(err, client, done);
        }
        const trackedClient = this.wrapClient(client);
        callback(undefined, trackedClient, done);
      });
    } else {
      // Promise-based signature
      return super.connect().then(client => {
        return this.wrapClient(client);
      });
    }
  }

  /**
   * Wraps a PoolClient with tracking functionality
   */
  private wrapClient(client: pg.PoolClient): pg.PoolClient {
    const originalQuery = client.query.bind(client);
    const addTrackingComment = this.addTrackingComment.bind(this);
    const trackConfig = this.trackConfig.bind(this);
    const getCallerSite = this.getCallerSite.bind(this);

    // Override the query method
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).query = function(queryTextOrConfig: any, values?: any, callback?: any): any {
      const callSite = getCallerSite();

      // Handle different query signatures
      if (typeof queryTextOrConfig === "string") {
        const trackedQuery = addTrackingComment(queryTextOrConfig, callSite);
        return originalQuery(trackedQuery, values, callback);
      } else if (queryTextOrConfig && typeof queryTextOrConfig === "object") {
        return originalQuery(trackConfig(queryTextOrConfig, callSite), values, callback);
      }

      return originalQuery(queryTextOrConfig, values, callback);
    };

    return client;
  }
}
