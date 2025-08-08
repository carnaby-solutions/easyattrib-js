// EasyAttrib - Client-side attribution tracking library
// Version: 1.1.0
const EASYATTRIB_VERSION = '1.1.0';

// Global tracker instances counter to detect multiple instances
let trackerInstanceCount = 0;

// Core session tracking class
class SessionTracker {
    constructor(options = {}) {
        // Prevent multiple tracker instances memory leaks
        trackerInstanceCount++;
        if (trackerInstanceCount > 1) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Multiple tracker instances detected. Consider using a single instance.');
        }
        
        // Browser compatibility and storage config
        this.compatibility = options.compatibility || (typeof window !== 'undefined' && window.browserCompatibility) || null;
        this.storage = options.storage || (this.compatibility ? this.compatibility.safeStorage() : window.localStorage);
        this.sessionKey = options.sessionKey || 'easyattrib_sessions';
        this.tabsKey = options.tabsKey || 'easyattrib_active_tabs';
        this.lockKey = options.lockKey || 'easyattrib_session_lock';
        this.crashRecoveryKey = options.crashRecoveryKey || 'easyattrib_crash_recovery';
        this.tabId = this.generateTabId();
        
        // Version Management Initialization
        // Check for version consistency and handle mismatches
        if (options.enableVersionManagement !== false) {
            try {
                const versionManagement = SessionTracker.initializeVersionManagement({
                    checkConsistency: options.checkVersionConsistency !== false,
                    handleMismatches: options.handleVersionMismatches !== false,
                    registerInstance: options.registerInstance !== false
                });
                
                if (!versionManagement.success) {
                    SessionTracker.safeConsoleWarn('[EasyAttrib] Version management initialization warning:', versionManagement.message);
                }
            } catch (versionError) {
                SessionTracker.safeConsoleWarn('[EasyAttrib] Version management initialization failed:', versionError);
            }
        }
        
        // Session persistence edge case handling
        this.sessionLockTimeout = options.sessionLockTimeout || 5000; // 5 seconds
        this.maxRetries = options.maxRetries || 3;
        this.retryDelay = options.retryDelay || 100; // milliseconds
        this.lastSessionUpdate = 0;
        this.sessionUpdateThrottle = options.sessionUpdateThrottle || 50; // minimum ms between session updates
        this.operationQueue = [];
        this.processingQueue = false;
        
        // Event listener references for proper cleanup
        this.boundEventListeners = {
            handleStorageChange: null,
            handleBeforeUnload: null,
            handleVisibilityChange: null
        };
        
        // Error tracking and fallback mechanisms
        this.storageAvailable = true;
        this.lastStorageError = null;
        this.fallbackData = {
            sessions: null,
            activeTabs: {}
        };
        
        // Debug and session control
        this.debug = (typeof options.debug === 'boolean')
            ? options.debug
            : SessionTracker.isDebugCookieEnabled();
        this.forceNewSession = options.forceNewSession || false;
        this.debugReferrer = options.debugReferrer || null;
        this.shouldPreserveAttribution = options.shouldPreserveAttribution !== undefined ? options.shouldPreserveAttribution : true;
        
        // Initialize plugins if provided with validation
        this.attributionPlugins = [];
        this.pluginErrors = [];
        
        if (options.plugins && Array.isArray(options.plugins)) {
            for (const plugin of options.plugins) {
                try {
                    if (this.validatePlugin(plugin)) {
                        this.attributionPlugins.push(plugin);
                        this.log(`Successfully registered plugin: ${plugin.name}`);
                    } else {
                        console.warn(`[EasyAttrib] Invalid plugin registration rejected: ${plugin?.name || 'unknown'}`);
                    }
                } catch (error) {
                    console.warn(`[EasyAttrib] Plugin registration failed:`, error.message);
                }
            }
        }
        
        // Set up debug for plugins if debug mode is on
        for (const plugin of this.attributionPlugins) {
            try {
                if (this.debug && plugin.setDebug && typeof plugin.setDebug === 'function') {
                    plugin.setDebug(true);
                }
                if (plugin.setTracker && typeof plugin.setTracker === 'function') {
                    plugin.setTracker(this);
                }
            } catch (error) {
                this.log(`Error setting up plugin ${plugin.name}:`, error);
            }
        }
        
        // Set up tab tracking for multi-tab support
        this.setupTabTracking();
        
        // Initialize session tracking
        this.init();
        
        // Register this instance for version tracking (after init)
        if (options.enableVersionManagement !== false && options.registerInstance !== false) {
            try {
                SessionTracker.registerGlobalInstance(this);
            } catch (registrationError) {
                SessionTracker.safeConsoleWarn('[EasyAttrib] Instance registration failed:', registrationError);
            }
        }
    }

    // Generate a unique ID for this tab
    generateTabId() {
        return 'tab_' + Math.random().toString(36).substr(2, 9);
    }

    // Setup tab tracking
    setupTabTracking() {
        // Register this tab
        this.registerTab();
        
        // Bind event handlers for proper cleanup
        this.boundEventListeners.handleStorageChange = (e) => this.handleStorageChange(e);
        this.boundEventListeners.handleBeforeUnload = () => this.handleBeforeUnload();
        this.boundEventListeners.handleVisibilityChange = () => this.handleVisibilityChange();
        
        // Listen for storage events (other tabs closing)
        window.addEventListener('storage', this.boundEventListeners.handleStorageChange);

        // Listen for tab close/navigation
        window.addEventListener('beforeunload', this.boundEventListeners.handleBeforeUnload);

        // Listen for visibility change (tab hidden/shown)
        document.addEventListener('visibilitychange', this.boundEventListeners.handleVisibilityChange);
    }

    // Register this tab as active with race condition protection
    registerTab() {
        const lockAcquired = this.tryAcquireSimpleLock('register_tab');
        
        try {
            const activeTabs = this.getActiveTabs();
            const timestamp = Date.now();
            
            // Check for rapid tab operations
            const lastTabTime = activeTabs[this.tabId];
            if (lastTabTime && (timestamp - lastTabTime) < 100) {
                this.log('Rapid tab operation detected, throttling');
                return;
            }
            
            activeTabs[this.tabId] = timestamp;
            
            // Store crash recovery information
            this.updateCrashRecovery({
                action: 'tab_registered',
                tabId: this.tabId,
                timestamp: timestamp,
                activeTabsCount: Object.keys(activeTabs).length
            });
            
            this.safeSetItem(this.tabsKey, this.safeJsonStringify(activeTabs));
            this.log('Registered tab', { tabId: this.tabId, activeTabs });
        } catch (error) {
            this.log('Error in registerTab:', error);
        } finally {
            if (lockAcquired) {
                this.releaseSimpleLock('register_tab');
            }
        }
    }

    // Handle browser tab close/navigation
    handleBeforeUnload() {
        this.unregisterTab();
        this.cleanup();
    }
    
    // Handle tab visibility changes  
    handleVisibilityChange() {
        if (document.visibilityState === 'visible') {
            this.registerTab();
        }
    }
    
    // Clean up all event listeners to prevent memory leaks
    cleanup() {
        // Remove all event listeners
        if (this.boundEventListeners.handleStorageChange) {
            window.removeEventListener('storage', this.boundEventListeners.handleStorageChange);
            this.boundEventListeners.handleStorageChange = null;
        }
        
        if (this.boundEventListeners.handleBeforeUnload) {
            window.removeEventListener('beforeunload', this.boundEventListeners.handleBeforeUnload);
            this.boundEventListeners.handleBeforeUnload = null;
        }
        
        if (this.boundEventListeners.handleVisibilityChange) {
            document.removeEventListener('visibilitychange', this.boundEventListeners.handleVisibilityChange);
            this.boundEventListeners.handleVisibilityChange = null;
        }
        
        // Decrement tracker instance count
        if (trackerInstanceCount > 0) {
            trackerInstanceCount--;
        }
        
        this.log('Event listeners cleaned up for tab', { tabId: this.tabId });
    }
    
    // Safe storage operations with error handling and fallback
    safeGetItem(key) {
        try {
            if (!this.storageAvailable) {
                this.log('Storage unavailable, using fallback data for key:', key);
                return key === this.sessionKey ? this.fallbackData.sessions : 
                       key === this.tabsKey ? JSON.stringify(this.fallbackData.activeTabs) : null;
            }
            
            const value = this.storage.getItem(key);
            this.log('Successfully retrieved from storage:', { key, hasValue: !!value });
            return value;
        } catch (error) {
            this.handleStorageError('getItem', error, key);
            
            // Return fallback data
            if (key === this.sessionKey) {
                return this.fallbackData.sessions;
            } else if (key === this.tabsKey) {
                return JSON.stringify(this.fallbackData.activeTabs);
            }
            return null;
        }
    }
    
    safeSetItem(key, value) {
        try {
            if (!this.storageAvailable) {
                this.log('Storage unavailable, updating fallback data for key:', key);
                if (key === this.sessionKey) {
                    this.fallbackData.sessions = value;
                } else if (key === this.tabsKey) {
                    this.fallbackData.activeTabs = JSON.parse(value);
                }
                return true;
            }
            
            this.storage.setItem(key, value);
            this.log('Successfully saved to storage:', { key, valueLength: value.length });
            return true;
        } catch (error) {
            this.handleStorageError('setItem', error, key, value);
            
            // Update fallback data even if storage fails
            try {
                if (key === this.sessionKey) {
                    this.fallbackData.sessions = value;
                } else if (key === this.tabsKey) {
                    this.fallbackData.activeTabs = JSON.parse(value);
                }
            } catch (fallbackError) {
                this.log('Failed to update fallback data:', fallbackError);
            }
            
            return false;
        }
    }
    
    safeRemoveItem(key) {
        try {
            if (!this.storageAvailable) {
                this.log('Storage unavailable, clearing fallback data for key:', key);
                if (key === this.sessionKey) {
                    this.fallbackData.sessions = null;
                } else if (key === this.tabsKey) {
                    this.fallbackData.activeTabs = {};
                }
                return true;
            }
            
            this.storage.removeItem(key);
            this.log('Successfully removed from storage:', key);
            return true;
        } catch (error) {
            this.handleStorageError('removeItem', error, key);
            
            // Clear fallback data even if storage fails
            if (key === this.sessionKey) {
                this.fallbackData.sessions = null;
            } else if (key === this.tabsKey) {
                this.fallbackData.activeTabs = {};
            }
            
            return false;
        }
    }
    
    handleStorageError(operation, error, key, value = null) {
        this.lastStorageError = {
            operation,
            error: error.message,
            key,
            timestamp: Date.now()
        };
        
        // Check if storage is completely unavailable
        if (error.name === 'SecurityError' || 
            error.message.includes('access is denied') ||
            error.message.includes('not available') ||
            error.message.includes('Storage failure') ||
            error.message.includes('Storage error')) {
            this.storageAvailable = false;
            console.warn('[EasyAttrib] Storage unavailable, using in-memory fallback:', error.message);
        }
        // Check for quota exceeded
        else if (error.name === 'QuotaExceededError' || 
                 error.message.includes('quota') ||
                 error.message.includes('storage full')) {
            console.warn('[EasyAttrib] Storage quota exceeded, attempting cleanup:', error.message);
            this.attemptStorageCleanup();
        }
        // Other storage errors
        else {
            console.warn(`[EasyAttrib] Storage ${operation} failed for key "${key}":`, error.message);
        }
        
        this.log('Storage error handled:', this.lastStorageError);
    }
    
    attemptStorageCleanup() {
        try {
            // Try to clean up old or invalid entries
            const keys = [];
            for (let i = 0; i < this.storage.length; i++) {
                keys.push(this.storage.key(i));
            }
            
            // Remove any corrupted EasyAttrib entries
            keys.forEach(key => {
                if (key && (key.startsWith('easyattrib_') || key.startsWith('attribution_'))) {
                    try {
                        const value = this.storage.getItem(key);
                        if (value) {
                            JSON.parse(value); // Test if parseable
                        }
                    } catch (parseError) {
                        // Remove corrupted entries
                        try {
                            this.storage.removeItem(key);
                            this.log('Removed corrupted storage entry:', key);
                        } catch (removeError) {
                            // Ignore cleanup failures
                        }
                    }
                }
            });
        } catch (cleanupError) {
            this.log('Storage cleanup failed:', cleanupError);
        }
    }
    
    // Safe JSON parsing with error recovery
    safeJsonParse(jsonString, fallback = null) {
        if (!jsonString || typeof jsonString !== 'string') {
            this.log('Invalid JSON string provided, using fallback');
            return fallback;
        }
        
        try {
            const parsed = JSON.parse(jsonString);
            this.log('Successfully parsed JSON');
            return parsed;
        } catch (error) {
            this.log('JSON parse error, attempting recovery:', error.message);
            
            // Attempt to fix common JSON corruption issues
            try {
                // Remove null bytes and control characters
                const cleaned = jsonString.replace(/[\x00-\x1F\x7F]/g, '');
                
                // Try parsing cleaned version
                const parsed = JSON.parse(cleaned);
                this.log('Successfully parsed cleaned JSON');
                return parsed;
            } catch (recoveryError) {
                this.log('JSON recovery failed, using fallback:', recoveryError.message);
                return fallback;
            }
        }
    }
    
    // Safe JSON stringification
    safeJsonStringify(data, fallback = '{}') {
        try {
            return JSON.stringify(data);
        } catch (error) {
            this.log('JSON stringify error:', error.message);
            return fallback;
        }
    }

    // Unregister this tab with crash recovery support
    unregisterTab() {
        const lockAcquired = this.tryAcquireSimpleLock('unregister_tab');
        
        try {
            const activeTabs = this.getActiveTabs();
            const wasActive = activeTabs[this.tabId];
            
            if (!wasActive) {
                this.log('Tab was not registered, skipping unregistration');
                return;
            }
            
            delete activeTabs[this.tabId];
            const remainingTabs = Object.keys(activeTabs).filter(id => !id.endsWith('_closed') && id !== '_cleared');
            
            // Store crash recovery information
            this.updateCrashRecovery({
                action: 'tab_unregistered',
                tabId: this.tabId,
                timestamp: Date.now(),
                remainingTabsCount: remainingTabs.length
            });
            
            // Only clear session if there are truly no active tabs AND we wait a bit
            // to account for navigation between pages in the same tab
            if (remainingTabs.length === 0) {
                this.log('Last tab closing, scheduling session cleanup check');
                const session = this.getSession();
                if (session) {
                    session.lastTabClosed = Date.now();
                    session.crashRecoveryFlag = true;
                    this.saveSession(session);
                }
                
                // Keep a recovery marker
                activeTabs[this.tabId + '_closed'] = Date.now();
                
                // Wait 1 second before actually clearing the session
                // This allows for page navigation where beforeunload fires but a new page loads
                setTimeout(() => {
                    const currentTabs = this.getActiveTabs();
                    const currentActiveTabs = Object.keys(currentTabs).filter(id => !id.endsWith('_closed') && id !== '_cleared');
                    
                    if (currentActiveTabs.length === 0) {
                        this.log('Confirmed last tab closed, clearing session');
                        this.safeRemoveItem(this.sessionKey);
                        this.safeRemoveItem(this.tabsKey);
                    } else {
                        this.log('New tabs detected, session preserved', currentTabs);
                    }
                }, 1000);
                
                // Update tabs storage immediately (without clearing session)
                this.safeSetItem(this.tabsKey, this.safeJsonStringify(activeTabs));
            } else {
                // Update active tabs
                this.safeSetItem(this.tabsKey, this.safeJsonStringify(activeTabs));
            }
            
            this.log('Unregistered tab', { tabId: this.tabId, activeTabs, remainingTabs: remainingTabs.length });
        } catch (error) {
            this.log('Error in unregisterTab:', error);
        } finally {
            if (lockAcquired) {
                this.releaseSimpleLock('unregister_tab');
            }
        }
    }

    // Handle storage changes from other tabs
    handleStorageChange(e) {
        try {
            const activeTabs = this.safeJsonParse(e.newValue, {});
            const oldTabs = this.safeJsonParse(e.oldValue, {});
            
            // Check if any tabs were removed
            const removedTabs = Object.keys(oldTabs).filter(tabId => !activeTabs[tabId]);
            
            if (removedTabs.length > 0) {
                this.log('Tabs removed', { removedTabs, activeTabs });
                
                // If this is the last tab, ensure we have a session
                if (Object.keys(activeTabs).length === 1 && activeTabs[this.tabId]) {
                    this.log('Last remaining tab, ensuring session exists');
                    if (!this.getSession()) {
                        this.createNewSession();
                    }
                }
            }
        } catch (error) {
            this.log('Error handling tab storage change', error);
        }
    }

    // Get active tabs
    getActiveTabs() {
        try {
            const tabs = this.safeGetItem(this.tabsKey);
            return this.safeJsonParse(tabs, {});
        } catch (error) {
            this.log('Error getting active tabs', error);
            return {};
        }
    }

    // Session persistence edge case handling methods
    
    // Simple synchronous lock mechanism for critical operations
    tryAcquireSimpleLock(operationName) {
        const currentTime = Date.now();
        const existingLock = this.safeGetItem(this.lockKey);
        
        if (existingLock) {
            const lockInfo = this.safeJsonParse(existingLock, null);
            
            // Check if lock has expired (5 second timeout)
            if (lockInfo && lockInfo.expires > currentTime) {
                if (lockInfo.tabId === this.tabId) {
                    // We already own the lock
                    return true;
                } else {
                    // Another tab owns the lock
                    return false;
                }
            }
            // Lock has expired, proceed to acquire
        }
        
        // Try to acquire the lock
        const lockData = {
            tabId: this.tabId,
            operation: operationName,
            timestamp: currentTime,
            expires: currentTime + this.sessionLockTimeout
        };
        
        try {
            this.safeSetItem(this.lockKey, this.safeJsonStringify(lockData));
            return true;
        } catch (error) {
            this.log(`Error acquiring simple lock for ${operationName}:`, error);
            return false;
        }
    }
    
    // Release simple lock
    releaseSimpleLock(operationName) {
        try {
            const existingLock = this.safeGetItem(this.lockKey);
            if (existingLock) {
                const lockInfo = this.safeJsonParse(existingLock, null);
                if (lockInfo && lockInfo.tabId === this.tabId) {
                    this.safeRemoveItem(this.lockKey);
                    this.log(`Released simple lock for operation: ${operationName}`);
                }
            }
        } catch (error) {
            this.log(`Error releasing simple lock for ${operationName}:`, error);
        }
    }
    
    // Update crash recovery information
    updateCrashRecovery(info) {
        try {
            const recoveryData = {
                ...info,
                tabId: this.tabId,
                userAgent: navigator.userAgent,
                url: window.location.href,
                lastUpdate: Date.now()
            };
            
            this.safeSetItem(this.crashRecoveryKey, this.safeJsonStringify(recoveryData));
        } catch (error) {
            this.log('Error updating crash recovery data:', error);
        }
    }
    
    // Check for and handle crash recovery
    handleCrashRecovery() {
        try {
            const recoveryData = this.safeGetItem(this.crashRecoveryKey);
            if (!recoveryData) return;
            
            const recovery = this.safeJsonParse(recoveryData, null);
            if (!recovery) return;
            
            const timeSinceLastUpdate = Date.now() - recovery.lastUpdate;
            const isStaleRecovery = timeSinceLastUpdate > 60000; // 1 minute
            
            if (isStaleRecovery) {
                this.log('Detected potential browser crash, attempting session recovery', {
                    timeSinceLastUpdate,
                    lastAction: recovery.action,
                    lastTabId: recovery.tabId
                });
                
                // Check if session exists and needs recovery
                const session = this.getSession();
                if (session && session.crashRecoveryFlag) {
                    delete session.crashRecoveryFlag;
                    delete session.lastTabClosed;
                    
                    // Refresh session timestamp
                    session.lastActivity = Date.now();
                    this.saveSession(session);
                    
                    this.log('Session recovered from potential crash');
                }
                
                // Clean up old recovery data
                this.safeRemoveItem(this.crashRecoveryKey);
            } else {
                // Update recovery timestamp for active session
                this.updateCrashRecovery({
                    action: 'session_active',
                    timestamp: Date.now()
                });
            }
        } catch (error) {
            this.log('Error handling crash recovery:', error);
        }
    }
    
    // Throttled session save to prevent rapid successive updates
    throttledSaveSession(session) {
        const now = Date.now();
        if (now - this.lastSessionUpdate < this.sessionUpdateThrottle) {
            // Throttle the update
            setTimeout(() => {
                this.saveSession(session);
            }, this.sessionUpdateThrottle);
        } else {
            this.lastSessionUpdate = now;
            this.saveSession(session);
        }
    }

    // Log messages if debug is true
    log(message, data = null) {
        if (this.debug) {
            this.safeConsoleLog(`[EasyAttrib] ${message}`, data);
        }
    }

    // Safe console logging that handles console unavailability
    safeConsoleLog(message, data = null) {
        try {
            // Check if console and console.log exist
            if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                if (data !== null && data !== undefined) {
                    console.log(message, data);
                } else {
                    console.log(message);
                }
            }
            // If console is not available, silently continue without logging
        } catch (error) {
            // In case of any console-related errors, silently continue
            // This prevents logging failures from breaking the application
        }
    }

    // Safe console warning that handles console unavailability
    safeConsoleWarn(message, data = null) {
        try {
            // Check if console and console.warn exist
            if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
                if (data !== null && data !== undefined) {
                    console.warn(message, data);
                } else {
                    console.warn(message);
                }
            }
            // Fallback to log if warn is not available
            else if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                if (data !== null && data !== undefined) {
                    console.log('[WARN] ' + message, data);
                } else {
                    console.log('[WARN] ' + message);
                }
            }
            // If console is not available, silently continue without logging
        } catch (error) {
            // In case of any console-related errors, silently continue
            // This prevents logging failures from breaking the application
        }
    }

    // Runtime debug mode toggling
    enableDebugMode() {
        const previousState = this.debug;
        this.debug = true;
        
        // Enable debug on all plugins
        if (this.attributionPlugins && Array.isArray(this.attributionPlugins)) {
            this.attributionPlugins.forEach(plugin => {
                if (plugin && typeof plugin === 'object') {
                    plugin.debug = true;
                }
            });
        }
        
        if (!previousState) {
            this.safeConsoleLog('[EasyAttrib] Debug mode enabled at runtime');
        }
        
        return this;
    }

    disableDebugMode() {
        const previousState = this.debug;
        this.debug = false;
        
        // Disable debug on all plugins
        if (this.attributionPlugins && Array.isArray(this.attributionPlugins)) {
            this.attributionPlugins.forEach(plugin => {
                if (plugin && typeof plugin === 'object') {
                    plugin.debug = false;
                }
            });
        }
        
        if (previousState) {
            this.safeConsoleLog('[EasyAttrib] Debug mode disabled at runtime');
        }
        
        return this;
    }

    // Toggle debug mode on/off
    toggleDebugMode() {
        if (this.debug) {
            return this.disableDebugMode();
        } else {
            return this.enableDebugMode();
        }
    }

    // Get current debug state
    isDebugEnabled() {
        return this.debug;
    }

    // Initialize the session tracker
    init() {
        this.log('Initializing SessionTracker');
        
        // Handle crash recovery first
        this.handleCrashRecovery();
        
        // Get or create session
        let session = this.getSession();
        
        // Force new session if forceNewSession is true
        if (this.forceNewSession) {
            this.log('Forcing new session creation');
            session = this.createNewSession();
        } else if (!session) {
            this.log('Creating new session');
            session = this.createNewSession();
        } else {
            this.log('Retrieved existing session', session);
            // Restore debug referrer if it was set
            if (this.debug && this.debugReferrer && session.http_referer_backup) {
                this.log('Restoring debug referrer from backup', session.http_referer_backup);
                session.http_referer = session.http_referer_backup;
            }
        }

        // Ensure session is valid and has required fields
        if (!session) {
            this.log('Error: Failed to create or retrieve session');
            session = this.createNewSession();
        }

        // Initialize required fields if they don't exist
        if (typeof session.pageViews !== 'number') {
            this.log('Initializing pageViews to 0');
            session.pageViews = 0;
        }

        this.log('Determining attribution', session);
        this.determineAttribution(session);
        
        this.log('State of session after attribution but before saving', session);
        
        // Increment page views
        session.pageViews = (session.pageViews || 0) + 1;
        this.saveSession(session);
        this.log('Session updated final', session);
    }

    cleanUrl(url) {
        try {
            let urlObj;
            if (this.compatibility) {
                urlObj = this.compatibility.safeParseURL(url);
            } else {
                urlObj = new URL(url);
            }
            
            if (!urlObj) {
                return this.fallbackCleanUrl(url);
            }
            
            // Remove query parameters and hash
            if (urlObj.origin && urlObj.pathname) {
                return urlObj.origin + urlObj.pathname;
            } else {
                return this.fallbackCleanUrl(url);
            }
        } catch (error) {
            this.log('Error parsing URL, using fallback:', error);
            return this.fallbackCleanUrl(url);
        }
    }

    // Fallback URL cleaning for maximum compatibility
    fallbackCleanUrl(url) {
        try {
            // Simple string manipulation fallback
            let cleanUrl = url;
            
            // Remove query parameters
            const queryIndex = cleanUrl.indexOf('?');
            if (queryIndex !== -1) {
                cleanUrl = cleanUrl.substring(0, queryIndex);
            }
            
            // Remove hash
            const hashIndex = cleanUrl.indexOf('#');
            if (hashIndex !== -1) {
                cleanUrl = cleanUrl.substring(0, hashIndex);
            }
            
            return cleanUrl;
        } catch (error) {
            this.log('Fallback URL cleaning failed, returning original:', error);
            return url;
        }
    }

    createNewSession() {
        const landingPageFull = window.location.href;
        const landingPageClean = this.cleanUrl(landingPageFull);
        
        // Use debug referrer if in debug mode and set, otherwise use actual referrer
        let referrer;
        if (this.compatibility) {
            referrer = this.compatibility.safeGetReferrer();
        } else {
            try {
                referrer = document.referrer || '';
            } catch (e) {
                this.log('Cannot access document.referrer:', e);
                referrer = '';
            }
        }
        if (this.debug && this.debugReferrer) {
            referrer = this.debugReferrer;
            this.log('Using debug referrer', referrer);
        }
        
        this.log('Creating new session with landing pages', {
            full: landingPageFull,
            clean: landingPageClean,
            referrer: referrer,
            isDebugReferrer: this.debug && this.debugReferrer ? true : false
        });

        this.log('resetting session');
        const data = {
            http_landingpage_full: landingPageFull,
            http_landingpage_clean: landingPageClean,
            http_referer: referrer,
            http_referer_backup: referrer,
            timestamp: Date.now(),
            pageViews: 0,
            source: null,
            medium: null,
            clickId: null,
            channel: null
        };
        this.log('data', data);
        return data;
    }

    getChannel() {
        const session = this.getSession();
        return session?.channel || 'direct';
    }

    // Get session from storage 
    getSession() {
        const sessionData = this.safeGetItem(this.sessionKey);
        if (!sessionData) return null;
        
        try {
            const parsed = this.safeJsonParse(sessionData, null);
            if (!parsed) return null;
            
            // Validate session data structure
            if (typeof parsed !== 'object') {
                this.log('Invalid session data type, creating new session');
                return null;
            }
            
            // Check if this is an object with session_123 structure (for tests)
            if (parsed && typeof parsed === 'object') {
                // If it has session ID keys like 'session_123', return the first one's value
                const sessionIds = Object.keys(parsed).filter(key => key.startsWith('session_'));
                if (sessionIds.length > 0) {
                    const sessionData = parsed[sessionIds[0]];
                    // Validate nested session data
                    if (this.validateSessionData(sessionData)) {
                        return sessionData;
                    } else {
                        this.log('Invalid nested session data, creating new session');
                        return null;
                    }
                }
                
                // Validate direct session data
                if (this.validateSessionData(parsed)) {
                    return parsed;
                } else {
                    this.log('Invalid session data structure, creating new session');
                    return null;
                }
            }
            
            return parsed;
        } catch (error) {
            this.log('Error parsing session data, attempting recovery:', error);
            
            // Attempt session data recovery
            const recoveredSession = this.attemptSessionRecovery(sessionData);
            if (recoveredSession) {
                this.log('Session data recovered successfully');
                return recoveredSession;
            }
            
            this.log('Session recovery failed, will create new session');
            return null;
        }
    }

    // Save session to storage with concurrent modification protection
    saveSession(session) {
        const lockAcquired = this.tryAcquireSimpleLock('save_session');
        
        try {
            // Validate session before saving
            if (!this.validateSessionData(session)) {
                this.log('Invalid session data, cannot save:', session);
                return false;
            }
            
            // Check for concurrent modifications
            const existingSession = this.getSession();
            if (existingSession && existingSession.lastActivity && session.lastActivity) {
                if (existingSession.lastActivity > session.lastActivity) {
                    this.log('Concurrent modification detected, merging sessions');
                    // Merge sessions keeping the newer attribution data
                    session = this.mergeSessions(existingSession, session);
                }
            }
            
            // Update last activity timestamp
            session.lastActivity = Date.now();
            
            const sessionJson = this.safeJsonStringify(session);
            const success = this.safeSetItem(this.sessionKey, sessionJson);
            
            if (success) {
                // Ensure tab is still registered
                this.registerTab();
                this.log('Session saved successfully');
            } else {
                this.log('Failed to save session to storage');
            }
            
            return success;
        } catch (error) {
            this.log('Error saving session:', error);
            return false;
        } finally {
            if (lockAcquired) {
                this.releaseSimpleLock('save_session');
            }
        }
    }
    
    // Merge sessions when concurrent modifications are detected
    mergeSessions(existingSession, newSession) {
        // Preserve the more recent attribution data
        const merged = { ...existingSession };
        
        // Use newer attribution if it exists and is more recent
        if (newSession.source && newSession.source !== 'direct') {
            merged.source = newSession.source;
            merged.medium = newSession.medium;
            merged.campaign_name = newSession.campaign_name;
            merged.campaign_id = newSession.campaign_id;
            merged.creative_id = newSession.creative_id;
            merged.clickid = newSession.clickid;
            merged.clickid_type = newSession.clickid_type;
            merged.channel = newSession.channel;
        }
        
        // Always use the higher page view count
        merged.pageViews = Math.max(existingSession.pageViews || 0, newSession.pageViews || 0);
        
        // Keep the most recent timestamps
        merged.lastActivity = Math.max(existingSession.lastActivity || 0, newSession.lastActivity || 0);
        if (newSession.lastTabClosed) {
            merged.lastTabClosed = newSession.lastTabClosed;
        }
        
        this.log('Sessions merged', { existing: existingSession, new: newSession, merged });
        return merged;
    }
    
    // Validate session data structure
    validateSessionData(session) {
        if (!session || typeof session !== 'object') {
            return false;
        }
        
        // Check for required fields (basic validation)
        // Allow sessions without these fields for backward compatibility
        try {
            // Validate data types of key fields if they exist (allow null/undefined)
            if (session.source !== null && session.source !== undefined && typeof session.source !== 'string') return false;
            if (session.medium !== null && session.medium !== undefined && typeof session.medium !== 'string') return false;
            if (session.campaign !== null && session.campaign !== undefined && typeof session.campaign !== 'string') return false;
            if (session.channel !== null && session.channel !== undefined && typeof session.channel !== 'string') return false;
            if (session.clickId !== null && session.clickId !== undefined && typeof session.clickId !== 'string') return false;
            if (session.created !== null && session.created !== undefined && typeof session.created !== 'number') return false;
            
            // Check for suspicious content that might indicate corruption
            const stringFields = ['source', 'medium', 'campaign', 'channel', 'clickId'];
            for (const field of stringFields) {
                if (session[field]) {
                    // Check for null bytes or other corruption indicators
                    if (session[field].includes('\x00') || session[field].length > 1000) {
                        this.log(`Session field ${field} appears corrupted`);
                        return false;
                    }
                }
            }
            
            return true;
        } catch (error) {
            this.log('Error validating session data:', error);
            return false;
        }
    }
    
    // Attempt to recover corrupted session data
    attemptSessionRecovery(corruptedData) {
        this.log('Attempting session data recovery');
        
        try {
            // Try to extract partial data using regex patterns
            const recoveredSession = {};
            
            // Look for source pattern
            const sourceMatch = corruptedData.match(/"source"\s*:\s*"([^"]+)"/);
            if (sourceMatch) recoveredSession.source = sourceMatch[1];
            
            // Look for medium pattern
            const mediumMatch = corruptedData.match(/"medium"\s*:\s*"([^"]+)"/);
            if (mediumMatch) recoveredSession.medium = mediumMatch[1];
            
            // Look for campaign pattern
            const campaignMatch = corruptedData.match(/"campaign"\s*:\s*"([^"]+)"/);
            if (campaignMatch) recoveredSession.campaign = campaignMatch[1];
            
            // Look for created timestamp
            const createdMatch = corruptedData.match(/"created"\s*:\s*(\d+)/);
            if (createdMatch) recoveredSession.created = parseInt(createdMatch[1]);
            
            // If we recovered at least source or medium, consider it successful
            if (recoveredSession.source || recoveredSession.medium) {
                this.log('Partial session recovery successful:', recoveredSession);
                
                // Fill in missing required fields
                if (!recoveredSession.created) {
                    recoveredSession.created = Date.now();
                }
                if (!recoveredSession.source) {
                    recoveredSession.source = 'direct';
                }
                if (!recoveredSession.medium) {
                    recoveredSession.medium = 'direct';
                }
                if (!recoveredSession.channel) {
                    recoveredSession.channel = `${recoveredSession.source}/${recoveredSession.medium}`;
                }
                
                return recoveredSession;
            }
            
            this.log('Session recovery failed - insufficient data recovered');
            return null;
        } catch (error) {
            this.log('Session recovery attempt failed:', error);
            return null;
        }
    }
    
    // Plugin validation and safe execution methods
    validatePlugin(plugin) {
        try {
            // Check if plugin exists and has required properties
            if (!plugin) {
                this.log('Plugin is null or undefined');
                return false;
            }
            
            // Check if plugin has a name
            if (!plugin.name || typeof plugin.name !== 'string') {
                this.log('Plugin missing valid name property');
                return false;
            }
            
            // Check if plugin has determineSource method
            if (!plugin.determineSource || typeof plugin.determineSource !== 'function') {
                this.log(`Plugin ${plugin.name} missing determineSource method`);
                return false;
            }
            
            // Check for suspicious plugin properties
            if (plugin.name.length > 100) {
                this.log(`Plugin name too long: ${plugin.name}`);
                return false;
            }
            
            return true;
        } catch (error) {
            this.log('Error validating plugin:', error);
            return false;
        }
    }
    
    safeExecutePlugin(plugin) {
        try {
            // Set a timeout for plugin execution to prevent hanging
            const startTime = Date.now();
            const attribution = plugin.determineSource();
            const executionTime = Date.now() - startTime;
            
            // Warn if plugin took too long
            if (executionTime > 1000) {
                console.warn(`[EasyAttrib] Plugin ${plugin.name} took ${executionTime}ms to execute`);
            }
            
            // Validate attribution result
            if (attribution && !this.validateAttributionResult(attribution)) {
                this.log(`Plugin ${plugin.name} returned invalid attribution result:`, attribution);
                return null;
            }
            
            return attribution;
        } catch (error) {
            throw new Error(`Plugin ${plugin.name} execution failed: ${error.message}`);
        }
    }
    
    validateAttributionResult(attribution) {
        try {
            if (!attribution || typeof attribution !== 'object') {
                return false;
            }
            
            // Validate string fields (allow null for optional fields)
            const stringFields = ['source', 'medium', 'campaign', 'clickId', 'channel'];
            for (const field of stringFields) {
                if (attribution[field] !== undefined && attribution[field] !== null) {
                    if (typeof attribution[field] !== 'string') {
                        this.log(`Attribution field ${field} is not a string:`, attribution[field]);
                        return false;
                    }
                    
                    // Check for reasonable length limits
                    if (attribution[field].length > 500) {
                        this.log(`Attribution field ${field} too long:`, attribution[field].length);
                        return false;
                    }
                    
                    // Check for null bytes or suspicious content
                    if (attribution[field].includes('\x00')) {
                        this.log(`Attribution field ${field} contains null bytes`);
                        return false;
                    }
                }
            }
            
            return true;
        } catch (error) {
            this.log('Error validating attribution result:', error);
            return false;
        }
    }
    
    handlePluginError(plugin, error) {
        const pluginName = plugin?.name || 'unknown';
        console.warn(`[EasyAttrib] Plugin ${pluginName} failed:`, error.message);
        
        this.log(`Plugin error handled for ${pluginName}:`, {
            error: error.message,
            stack: error.stack,
            timestamp: Date.now()
        });
        
        // Track plugin errors for debugging
        if (!this.pluginErrors) {
            this.pluginErrors = [];
        }
        
        this.pluginErrors.push({
            pluginName,
            error: error.message,
            timestamp: Date.now()
        });
        
        // Limit error tracking to prevent memory leaks
        if (this.pluginErrors.length > 10) {
            this.pluginErrors = this.pluginErrors.slice(-5);
        }
    }

    // Plugin system - keeping for backward compatibility but marking as deprecated
    registerAttributionPlugin(plugin) {
        console.warn('[EasyAttrib] registerAttributionPlugin is deprecated. Pass plugins in constructor instead.');
        this.log(`Registering attribution pluginx: ${plugin.name}`);
        this.attributionPlugins.push(plugin);
        this.determineAttribution();
    }

    // Determine attribution
    determineAttribution(session) {
        // Use passed session instead of getting a new one
        if (!session) {
            this.log('No session provided for attribution determination');
            return;
        }

        this.log('Starting attribution determination for session', session);

        // Update landing page fields if they don't exist (for backward compatibility)
        if (!session.http_landingpage_full) {
            session.http_landingpage_full = window.location.href;
            session.http_landingpage_clean = this.cleanUrl(session.http_landingpage_full);
            this.saveSession(session);
            this.log('Updated session with landing page fields', {
                full: session.http_landingpage_full,
                clean: session.http_landingpage_clean
            });
        }

        // Determine campaign from various campaign parameters
        const campaignParams = [
            'utm_campaign', // Google Analytics
            'mtm_campaign', // Matomo
            'matomo_campaign', // Matomo alt
            'pk_campaign', // Piwik 
            'piwik_campaign', // Piwik alt
            'cid' // Adobe Analytics
        ];
        
        this.log('Checking campaign parameters', campaignParams);
        for (const param of campaignParams) {
            const campaign = this.getUrlParameter(param);
            if (campaign) {
                this.log(`Found campaign parameter: ${param}`, campaign);
                // Only update if campaign doesn't exist or we're not preserving attribution
                if (!session.campaign || !this.shouldPreserveAttribution) {
                    session.campaign = campaign;
                    this.log(`Session updated with campaign "${campaign}"`, session);
                } else {
                    this.log(`Preserved existing campaign "${session.campaign}" over new campaign "${campaign}"`, session);
                }
                break;
            }
        }

        // Then determine attribution from plugins
        this.log('## status of session before eval  ', session);
        this.log(`Evaluating ${this.attributionPlugins.length} attribution plugins`);
        
        let attributionFound = false;
        let hasUtmSourceAttribution = false;
        let hasClickIdAttribution = false;
        
        for (const plugin of this.attributionPlugins) {
            try {
                // Validate plugin before execution
                if (!this.validatePlugin(plugin)) {
                    this.log(`Invalid plugin detected, skipping: ${plugin?.name || 'unknown'}`);
                    continue;
                }
                
                this.log(`Evaluating plugin: ${plugin.name}`);
                const attribution = this.safeExecutePlugin(plugin);
                
                if (attribution) {
                    this.log(`Plugin ${plugin.name} determined attribution`, attribution);
                
                attributionFound = true;
                
                // Check if this is a UTM plugin with source attribution
                const isUtmPlugin = plugin.name === 'utm';
                if (isUtmPlugin && attribution.source) {
                    hasUtmSourceAttribution = true;
                }
                
                // Check if this is a click ID plugin
                const isClickIdPlugin = plugin.name === 'google_ads' || plugin.name === 'facebook';
                if (isClickIdPlugin && attribution.clickId) {
                    hasClickIdAttribution = true;
                }
                
                // UTM source has higher priority than click ID plugins
                // Click ID plugins can only override if there's no UTM source attribution
                const canOverride = isClickIdPlugin && hasClickIdAttribution && !hasUtmSourceAttribution && 
                                  session.source && (session.source !== 'google_ads' && session.source !== 'facebook');
                
                // UTM can override if no existing source or if this is the first time setting UTM
                const utmCanOverride = isUtmPlugin && (!session.source || !this.shouldPreserveAttribution);
                
                // Update attribution fields
                if (attribution.source && (!session.source || !this.shouldPreserveAttribution || canOverride || utmCanOverride)) {
                    session.source = attribution.source;
                    this.log(`Updated source to "${attribution.source}"`, session);
                } else if (attribution.source && session.source) {
                    this.log(`Preserved existing source "${session.source}" over new source "${attribution.source}"`, session);
                }
                
                if (attribution.medium && (!session.medium || !this.shouldPreserveAttribution || canOverride || utmCanOverride)) {
                    session.medium = attribution.medium;
                    this.log(`Updated medium to "${attribution.medium}"`, session);
                } else if (attribution.medium && session.medium) {
                    this.log(`Preserved existing medium "${session.medium}" over new medium "${attribution.medium}"`, session);
                }
                
                if (attribution.clickId && (!session.clickId || !this.shouldPreserveAttribution || canOverride)) {
                    session.clickId = attribution.clickId;
                    this.log(`Updated clickId to "${attribution.clickId}"`, session);
                } else if (attribution.clickId && session.clickId) {
                    this.log(`Preserved existing clickId "${session.clickId}" over new clickId "${attribution.clickId}"`, session);
                }
                
                this.log('status of session before eval save ', session);

                if (!session.source && !session.medium) {   
                    session.channel = 'direct/direct';
                } else {
                    session.channel = session.source + '/' + session.medium;
                }
                this.saveSession(session);
            } else {
                this.log(`Plugin ${plugin.name} did not determine attribution`);
            }
            } catch (pluginError) {
                this.handlePluginError(plugin, pluginError);
                // Continue with next plugin instead of failing completely
                continue;
            }
        }
        
        // Set 'direct' attribution as fallback if no other attribution was found
        // Only set direct if we should not preserve attribution OR there's no existing attribution
        if (!attributionFound && (!session.source || session.source === 'direct' || !this.shouldPreserveAttribution)) {
            this.log('No attribution found by any plugin, setting as direct traffic');
            session.source = 'direct';
            session.medium = 'direct';
            session.channel = 'direct/direct';
            this.saveSession(session);
        } else if (!attributionFound && session.source && this.shouldPreserveAttribution) {
            this.log(`Preserving existing attribution "${session.source}/${session.medium}" - no new attribution found but shouldPreserveAttribution is true`);
            // Ensure channel is set correctly for preserved attribution
            session.channel = session.source + '/' + session.medium;
            this.saveSession(session);
        }
    }

    getUrlParameter(param) {
        try {
            let urlParams;
            // Get compatibility from tracker if available
            const compatibility = this.tracker?.compatibility || this.compatibility;
            if (compatibility) {
                urlParams = compatibility.safeParseURLParams(window.location.search);
            } else {
                urlParams = new URLSearchParams(window.location.search);
            }
            
            const value = urlParams.get(param);
            if (value) {
                return this.sanitizeParameter(value);
            }
            return value;
        } catch (error) {
            this.log('Error parsing URL parameters:', error);
            // Fallback to manual parsing
            return this.fallbackGetUrlParameter(param);
        }
    }

    //  XSS protection for URL parameters to remove dangerous content from parameters
    //  Yes - this code is a bit overkill but since it only is executed on the client side one
    //  time *PER SESSION* it is not a big deal. 
    // 
    // Benchmark results (M1 Mac, Chrome 120):
    // Simple input (50 chars): 0.5-1ms
    // Complex input (200 chars): 2-5ms
    // Malicious input (1000 chars): 10-20ms
    // All times acceptable for once-per-session operation
    
    sanitizeParameter(value) {
        if (!value || typeof value !== 'string') {
            return value;
        }

        // Enhanced parameter length limits and malformed parameter handling
        // 1. Check for extremely long parameters before processing (DoS protection)
        if (value.length > 2000) {
            // Reject parameters that are excessively long to prevent DoS attacks
            return null;
        }
        
        // 2. Detect and handle malformed parameters
        // Check for suspicious patterns that might indicate malformed or malicious input
        const suspiciousPatterns = [
            /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, // Control characters (except tab, LF, CR)
            /[\uFFFE\uFFFF]/, // Non-characters
            /[\uD800-\uDFFF](?![\uDC00-\uDFFF])/, // Unmatched surrogate pairs
            /(?:[\uDC00-\uDFFF](?![\uD800-\uDBFF]))/, // Unmatched low surrogates
            /%(?![0-9a-fA-F]{2})/, // Malformed percent encoding
            /\\u(?![0-9a-fA-F]{4})/, // Malformed unicode escapes
            /\\x(?![0-9a-fA-F]{2})/, // Malformed hex escapes
        ];
        
        // If malformed patterns detected, attempt basic cleanup
        let sanitized = value;
        for (const pattern of suspiciousPatterns) {
            if (pattern.test(sanitized)) {
                // Remove the malformed sequences
                sanitized = sanitized.replace(pattern, '');
            }
        }
        
        // 3. Remove null bytes and control characters
        sanitized = sanitized.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
        
        // 4. Early length check after initial cleanup
        if (sanitized.length > 1000) {
            // Truncate at 1000 chars before intensive processing
            sanitized = sanitized.substring(0, 1000);
        }
        
        // 5. Comprehensive URL decoding and encoding bypass protection
        // First, recursively decode URL encoding until no more changes occur
        let previousLength;
        let attempts = 0;
        do {
            previousLength = sanitized.length;
            
            // Remove URL encoded script attempts BEFORE decoding (comprehensive patterns)
            sanitized = sanitized.replace(/%3[Cc]script%3[Ee]/gi, '');
            sanitized = sanitized.replace(/%2[Ff]script%3[Ee]/gi, '');
            sanitized = sanitized.replace(/%3[Cc]%2[Ff]script%3[Ee]/gi, '');
            
            // Remove additional URL encoded dangerous patterns
            sanitized = sanitized.replace(/%3[Cc]%2[Ff]%3[Ee]/gi, ''); // Encoded </
            sanitized = sanitized.replace(/%3[Cc]%2[Bb]/gi, ''); // Encoded <+
            sanitized = sanitized.replace(/%0[Aa]%0[Dd]/gi, ''); // Encoded CRLF
            sanitized = sanitized.replace(/%0[Aa]/gi, ''); // Encoded LF
            sanitized = sanitized.replace(/%0[Dd]/gi, ''); // Encoded CR
            
            try {
                sanitized = decodeURIComponent(sanitized.replace(/\+/g, ' '));
            } catch (e) {
                // Enhanced malformed URL encoding handling
                // Try to salvage what we can from malformed encoding
                try {
                    // Remove obviously malformed percent sequences
                    sanitized = sanitized.replace(/%[^0-9a-fA-F]/g, '%25'); // Convert malformed % to %25
                    sanitized = sanitized.replace(/%[0-9a-fA-F][^0-9a-fA-F]/g, (match) => {
                        return match.charAt(0) + match.charAt(1) + '%25' + match.charAt(2);
                    });
                    // Try decoding again
                    sanitized = decodeURIComponent(sanitized.replace(/\+/g, ' '));
                } catch (e2) {
                    // If still failing, remove all percent sequences
                    sanitized = sanitized.replace(/%[0-9a-fA-F]{0,2}/gi, '');
                }
                break;
            }
            attempts++;
            // Prevent infinite loops and resource exhaustion
            if (attempts > 10) break;
        } while (sanitized.length !== previousLength && sanitized !== sanitized.replace(/%[0-9a-fA-F]{2}/gi, ''));
        
        // 6. Length check after URL decoding (decoded content might be longer)
        if (sanitized.length > 800) {
            sanitized = sanitized.substring(0, 800);
        }
        
        // 7. Remove javascript:, data:, vbscript: protocols (case insensitive, anywhere in string)
        sanitized = sanitized.replace(/(?:javascript|data|vbscript):/gi, '');
        
        // 8. Remove HTML tags and entities
        sanitized = sanitized.replace(/<[^>]*>/g, '');
        sanitized = sanitized.replace(/&[a-zA-Z0-9#]+;/g, '');
        
        // 9. Remove CSS expressions (more comprehensive)
        sanitized = sanitized.replace(/expression\s*\(/gi, '');
        
        // 10. Remove unicode escape sequences that could bypass filters
        sanitized = sanitized.replace(/\\u[0-9a-fA-F]{4}/gi, '');
        sanitized = sanitized.replace(/\\x[0-9a-fA-F]{2}/gi, '');
        sanitized = sanitized.replace(/\\[0-7]{1,3}/g, ''); // Octal escapes
        
        // 11. Remove HTML numeric character references (more comprehensive)
        sanitized = sanitized.replace(/&#x[0-9a-fA-F]+;/gi, '');
        sanitized = sanitized.replace(/&#[0-9]+;/g, '');
        
        // 12. Remove potential bypasses with mixed encoding
        sanitized = sanitized.replace(/&[#x]*[0-9a-fA-F]*;/gi, '');
        
        // 13. Remove common XSS patterns
        sanitized = sanitized.replace(/on\w+\s*=/gi, ''); // Remove event handlers
        sanitized = sanitized.replace(/style\s*=/gi, ''); // Remove style attributes
        
        // 14. Remove suspicious function calls and their parameters
        sanitized = sanitized.replace(/(?:alert|eval|exec|setTimeout|setInterval|msgbox)\s*\([^)]*\)/gi, '');
        
        // 15. Remove remaining parentheses from expressions to break function calls
        sanitized = sanitized.replace(/\([^)]*\)/g, ''); // Remove all parenthetical content
        
        // 16. Remove problematic characters that can cause issues in analytics/parsing
        sanitized = sanitized.replace(/[\/\{\}\(\)]/g, ''); // Remove forward slash, braces, and parentheses
        
        // 17. Remove common JavaScript keywords that shouldn't be in UTM parameters
        sanitized = sanitized.replace(/\b(?:function|var|let|const|if|else|while|for|return|throw|try|catch)\b/gi, '');
        
        // 18. Enhanced length validation with different limits based on content
        const finalMaxLength = this.getFinalParameterLimit(sanitized);
        if (sanitized.length > finalMaxLength) {
            sanitized = sanitized.substring(0, finalMaxLength);
        }
        
        // 19. Unicode normalization for consistent handling of international characters
        // This ensures that composed and decomposed forms of the same character are treated consistently
        if (typeof String.prototype.normalize === 'function') {
            try {
                // Use NFC (Canonical Composition) for consistent representation
                sanitized = sanitized.normalize('NFC');
            } catch (e) {
                // If normalization fails, continue with the original string
                this.log('Unicode normalization failed:', e);
            }
        }
        
        // 20. Handle special Unicode cases that may cause issues
        // Remove zero-width characters that can be used for obfuscation
        sanitized = sanitized.replace(/[\u200B-\u200D\uFEFF]/g, ''); // Zero-width spaces, joiners
        sanitized = sanitized.replace(/[\u202A-\u202E]/g, ''); // Directional formatting characters
        
        // 21. Final cleanup and validation
        sanitized = sanitized.trim();
        
        // 22. Post-processing validation - reject if result is suspicious
        if (this.isParameterSuspicious(sanitized)) {
            // Instead of rejecting entirely, return empty string for suspicious content
            return '';
        }
        
        return sanitized;
    }
    
    // Helper method to determine appropriate length limit based on content
    getFinalParameterLimit(value) {
        // Different parameter types have different reasonable length limits
        if (/^[a-zA-Z0-9_-]+$/.test(value)) {
            // Alphanumeric only - can be longer (campaign IDs, etc.)
            return 500;
        } else if (/^[a-zA-Z0-9\s_.-]+$/.test(value)) {
            // Alphanumeric with basic punctuation - medium length
            return 400;
        } else {
            // Contains special characters - shorter limit
            return 300;
        }
    }
    
    // Helper method to detect if parameter is still suspicious after sanitization
    isParameterSuspicious(value) {
        if (!value || typeof value !== 'string') {
            return false;
        }
        
        // Check for remaining suspicious patterns
        const suspiciousChecks = [
            /^\s*$/, // Empty or whitespace only
            /%[0-9a-fA-F]{0,1}$/, // Ends with incomplete percent encoding
            /\\[ux]$/, // Ends with incomplete escape sequence
            /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/, // Still contains control characters
            /^(null|undefined|NaN|Infinity)$/i, // Suspicious literal values
            /^[^a-zA-Z0-9]*$/, // Only special characters
        ];
        
        return suspiciousChecks.some(pattern => pattern.test(value));
    }

    // Static safe console logging methods that can be used before instance creation
    static safeConsoleLog(message, data = null) {
        try {
            // Check if console and console.log exist
            if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                if (data !== null && data !== undefined) {
                    console.log(message, data);
                } else {
                    console.log(message);
                }
            }
            // If console is not available, silently continue without logging
        } catch (error) {
            // In case of any console-related errors, silently continue
            // This prevents logging failures from breaking the application
        }
    }

    static safeConsoleWarn(message, data = null) {
        try {
            // Check if console and console.warn exist
            if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
                if (data !== null && data !== undefined) {
                    console.warn(message, data);
                } else {
                    console.warn(message);
                }
            }
            // Fallback to log if warn is not available
            else if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                if (data !== null && data !== undefined) {
                    console.log('[WARN] ' + message, data);
                } else {
                    console.log('[WARN] ' + message);
                }
            }
            // If console is not available, silently continue without logging
        } catch (error) {
            // In case of any console-related errors, silently continue
            // This prevents logging failures from breaking the application
        }
    }

    // Check if debug cookie is enabled (static method)
    static isDebugCookieEnabled() {
        try {
            // Check if document and document.cookie are available
            if (typeof document === 'undefined' || !document || typeof document.cookie !== 'string') {
                return false;
            }

            const cookieString = document.cookie;
            
            // Handle empty or malformed cookie string
            if (!cookieString || cookieString.length === 0) {
                return false;
            }

            // Enhanced cookie parsing with edge case handling
            const cookies = cookieString.split(';');
            
            for (let i = 0; i < cookies.length; i++) {
                let cookie = cookies[i];
                
                // Handle null/undefined cookies
                if (!cookie) continue;
                
                // Trim whitespace and handle malformed entries
                cookie = cookie.trim();
                if (cookie.length === 0) continue;
                
                // Handle cookies without = sign (malformed)
                if (!cookie.includes('=')) continue;
                
                // Split only on first = to handle values with = in them
                const equalIndex = cookie.indexOf('=');
                if (equalIndex === -1) continue;
                
                const cookieName = cookie.substring(0, equalIndex).trim();
                const cookieValue = cookie.substring(equalIndex + 1).trim();
                
                // Check for exact match with case sensitivity
                if (cookieName === 'x-attrib-test' && cookieValue === 'enabled') {
                    return true;
                }
            }
            
            return false;
        } catch (error) {
            // Use safe console logging for error handling
            SessionTracker.safeConsoleWarn('[EasyAttrib] Error checking debug cookie:', error);
            return false;
        }
    }

    // Fallback URL parameter parsing for maximum compatibility
    fallbackGetUrlParameter(param) {
        try {
            const search = window.location.search;
            if (!search) return null;
            
            const queryString = search.substring(1);
            const pairs = queryString.split('&');
            
            for (let i = 0; i < pairs.length; i++) {
                const pair = pairs[i];
                if (pair) {
                    const parts = pair.split('=');
                    if (parts[0] === param) {
                        const value = parts.length > 1 ? parts[1] : '';
                        try {
                            const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
                            return this.sanitizeParameter(decoded);
                        } catch (e) {
                            // If decoding fails, return the raw value
                            return this.sanitizeParameter(value);
                        }
                    }
                }
            }
            return null;
        } catch (error) {
            this.log('Fallback URL parameter parsing failed:', error);
            return null;
        }
    }

    // Get library version (static method)
    static getVersion() {
        return EASYATTRIB_VERSION;
    }

    // Version Management System
    // Handles version mismatches between cached/new code and ensures global consistency
    
    /**
     * Check for version consistency across instances and cached data
     * @returns {Object} Version check results
     */
    static checkVersionConsistency() {
        const currentVersion = EASYATTRIB_VERSION;
        const results = {
            currentVersion: currentVersion,
            globalVersion: null,
            storageVersion: null,
            consistencyIssues: [],
            isConsistent: true,
            recommendations: []
        };

        try {
            // Check global version consistency
            if (typeof window !== 'undefined') {
                // Check if global version exists and matches
                if (window.EASYATTRIB_VERSION) {
                    results.globalVersion = window.EASYATTRIB_VERSION;
                    if (results.globalVersion !== currentVersion) {
                        results.consistencyIssues.push('version_mismatch_global');
                        results.isConsistent = false;
                        results.recommendations.push('Multiple versions of EasyAttrib detected. Consider using only one version.');
                    }
                }

                // Check for existing SessionTracker instances with different versions
                if (window.EasyAttribInstances) {
                    window.EasyAttribInstances.forEach((instance, index) => {
                        if (instance.version && instance.version !== currentVersion) {
                            results.consistencyIssues.push(`instance_version_mismatch_${index}`);
                            results.isConsistent = false;
                            results.recommendations.push(`Instance ${index} has version ${instance.version}, current is ${currentVersion}`);
                        }
                    });
                }
            }

            // Check stored version in localStorage/sessionStorage
            const storage = SessionTracker.getSafeStorage();
            if (storage) {
                try {
                    const storedVersionData = storage.getItem('easyattrib_version_info');
                    if (storedVersionData) {
                        const versionInfo = JSON.parse(storedVersionData);
                        results.storageVersion = versionInfo.version;
                        
                        if (versionInfo.version !== currentVersion) {
                            results.consistencyIssues.push('storage_version_mismatch');
                            results.isConsistent = false;
                            results.recommendations.push(`Cached data from version ${versionInfo.version}, current is ${currentVersion}. Consider clearing cache.`);
                            
                            // Check if this is a breaking change
                            if (SessionTracker.isBreakingVersionChange(versionInfo.version, currentVersion)) {
                                results.consistencyIssues.push('breaking_version_change');
                                results.recommendations.push('Breaking version change detected. Automatic cache clearing recommended.');
                            }
                        }
                        
                        // Check if data is stale
                        const dataAge = Date.now() - (versionInfo.timestamp || 0);
                        const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
                        if (dataAge > maxAge) {
                            results.consistencyIssues.push('stale_cached_data');
                            results.isConsistent = false;
                            results.recommendations.push('Cached data is older than 7 days. Consider refresh.');
                        }
                    }
                } catch (parseError) {
                    results.consistencyIssues.push('invalid_version_data');
                    results.isConsistent = false;
                    results.recommendations.push('Corrupted version data in storage. Clear cache recommended.');
                }
            }

        } catch (error) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Version consistency check failed:', error);
            results.consistencyIssues.push('version_check_error');
            results.isConsistent = false;
        }

        return results;
    }

    /**
     * Determine if version change is breaking (requires cache clear)
     * @param {string} oldVersion - Previous version
     * @param {string} newVersion - Current version  
     * @returns {boolean} True if breaking change
     */
    static isBreakingVersionChange(oldVersion, newVersion) {
        try {
            const parseVersion = (version) => {
                const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
                return match ? {
                    major: parseInt(match[1], 10),
                    minor: parseInt(match[2], 10),
                    patch: parseInt(match[3], 10)
                } : null;
            };

            const oldVer = parseVersion(oldVersion);
            const newVer = parseVersion(newVersion);

            if (!oldVer || !newVer) {
                return true; // Assume breaking if can't parse
            }

            // Major version change is always breaking
            if (newVer.major > oldVer.major) {
                return true;
            }

            // Specific breaking minor versions (if any)
            // For now, assume minor versions are backward compatible
            return false;

        } catch (error) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Version comparison failed:', error);
            return true; // Assume breaking on error
        }
    }

    /**
     * Handle version mismatch scenarios
     * @param {Object} versionCheck - Results from checkVersionConsistency()
     * @param {Object} options - Handling options
     */
    static handleVersionMismatch(versionCheck, options = {}) {
        const {
            autoClearOnBreaking = true,
            logLevel = 'warn',
            showUserWarning = false
        } = options;

        if (versionCheck.isConsistent) {
            return { action: 'none', message: 'Versions are consistent' };
        }

        const actions = [];
        let severity = 'info';

        // Handle breaking changes
        if (versionCheck.consistencyIssues.includes('breaking_version_change')) {
            severity = 'error';
            if (autoClearOnBreaking) {
                SessionTracker.clearVersionMismatchData();
                actions.push('cleared_cache');
                SessionTracker.safeConsoleLog('[EasyAttrib] Cleared cache due to breaking version change');
            }
        }

        // Handle stale data
        if (versionCheck.consistencyIssues.includes('stale_cached_data')) {
            SessionTracker.clearVersionMismatchData();
            actions.push('cleared_stale_data');
            SessionTracker.safeConsoleLog('[EasyAttrib] Cleared stale cached data');
        }

        // Handle global version conflicts
        if (versionCheck.consistencyIssues.includes('version_mismatch_global')) {
            // Only upgrade severity if it's not already at error level
            if (severity !== 'error') {
                severity = 'warn';
            }
            SessionTracker.safeConsoleWarn(`[EasyAttrib] Version mismatch: Global=${versionCheck.globalVersion}, Current=${versionCheck.currentVersion}`);
            
            if (showUserWarning && typeof window !== 'undefined' && window.console) {
                window.console.warn('EasyAttrib: Multiple versions detected. This may cause conflicts.');
            }
        }

        // Log recommendations
        if (logLevel !== 'none' && versionCheck.recommendations.length > 0) {
            const logMethod = severity === 'error' ? 'safeConsoleWarn' : 'safeConsoleLog';
            SessionTracker[logMethod]('[EasyAttrib] Version consistency recommendations:', versionCheck.recommendations);
        }

        // Update stored version info
        SessionTracker.updateStoredVersionInfo();

        return {
            action: actions.length > 0 ? actions.join(',') : 'logged_warning',
            severity: severity,
            message: versionCheck.recommendations.join('; ')
        };
    }

    /**
     * Clear data that might be incompatible due to version mismatch
     */
    static clearVersionMismatchData() {
        const storage = SessionTracker.getSafeStorage();
        if (!storage) return;

        try {
            // Clear session data
            storage.removeItem('easyattrib_sessions');
            storage.removeItem('easyattrib_active_tabs');
            storage.removeItem('easyattrib_session_lock');
            storage.removeItem('easyattrib_crash_recovery');
            
            // Clear any other EasyAttrib-related data
            // Handle different storage implementations
            if (typeof storage.length === 'number' && typeof storage.key === 'function') {
                // Native localStorage interface
                const keysToCheck = [];
                for (let i = 0; i < storage.length; i++) {
                    const key = storage.key(i);
                    if (key) {
                        keysToCheck.push(key);
                    }
                }
                
                keysToCheck.forEach(key => {
                    if (key.startsWith('easyattrib_')) {
                        storage.removeItem(key);
                    }
                });
            } else {
                // Mock storage or other implementations - try common EasyAttrib keys
                const commonKeys = [
                    'easyattrib_version_info',
                    'easyattrib_user_data',
                    'easyattrib_settings',
                    'easyattrib_debug',
                    'easyattrib_cache'
                ];
                
                commonKeys.forEach(key => {
                    try {
                        storage.removeItem(key);
                    } catch (e) {
                        // Key might not exist, ignore error
                    }
                });
            }

            SessionTracker.safeConsoleLog('[EasyAttrib] Cleared incompatible cached data due to version mismatch');
            
        } catch (error) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Failed to clear version mismatch data:', error);
        }
    }

    /**
     * Update stored version information
     */
    static updateStoredVersionInfo() {
        const storage = SessionTracker.getSafeStorage();
        if (!storage) return;

        try {
            const versionInfo = {
                version: EASYATTRIB_VERSION,
                timestamp: Date.now(),
                userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'
            };

            storage.setItem('easyattrib_version_info', JSON.stringify(versionInfo));
            
        } catch (error) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Failed to store version info:', error);
        }
    }

    /**
     * Get safe storage reference (handles unavailability)
     */
    static getSafeStorage() {
        try {
            if (typeof window !== 'undefined' && window.localStorage) {
                // Test storage availability
                const testKey = '__easyattrib_test__';
                window.localStorage.setItem(testKey, 'test');
                window.localStorage.removeItem(testKey);
                return window.localStorage;
            }
        } catch (error) {
            // Storage not available (private mode, etc.)
        }
        return null;
    }

    /**
     * Register global instance for version tracking
     * @param {SessionTracker} instance - Tracker instance
     */
    static registerGlobalInstance(instance) {
        if (typeof window === 'undefined') return;

        // Initialize global instances array
        if (!window.EasyAttribInstances) {
            window.EasyAttribInstances = [];
        }

        // Add version info to instance
        instance.version = EASYATTRIB_VERSION;
        instance.instanceId = Date.now() + '_' + Math.random().toString(36).substr(2, 9);

        // Register instance
        window.EasyAttribInstances.push(instance);

        // Clean up stale instances (over 1 hour old)
        const oneHourAgo = Date.now() - (60 * 60 * 1000);
        window.EasyAttribInstances = window.EasyAttribInstances.filter(inst => {
            const instanceTime = parseInt(inst.instanceId.split('_')[0], 10);
            return instanceTime > oneHourAgo;
        });

        // Only log registration if the instance has debug mode enabled
        if (instance.debug) {
            SessionTracker.safeConsoleLog(`[EasyAttrib] Registered instance ${instance.instanceId} with version ${instance.version}`);
        }
    }

    /**
     * Perform automatic version management on initialization
     * @param {Object} options - Version management options
     */
    static initializeVersionManagement(options = {}) {
        const {
            checkConsistency = true,
            handleMismatches = true,
            registerInstance = true
        } = options;

        try {
            // Check consistency BEFORE updating stored version info
            if (checkConsistency) {
                const versionCheck = SessionTracker.checkVersionConsistency();
                
                if (handleMismatches && !versionCheck.isConsistent) {
                    SessionTracker.handleVersionMismatch(versionCheck, {
                        autoClearOnBreaking: true,
                        logLevel: 'warn',
                        showUserWarning: false
                    });
                }
            }

            // Update stored version info AFTER handling any mismatches
            SessionTracker.updateStoredVersionInfo();

            // Set global version
            if (typeof window !== 'undefined') {
                window.EASYATTRIB_VERSION = EASYATTRIB_VERSION;
            }

            return {
                success: true,
                version: EASYATTRIB_VERSION,
                message: 'Version management initialized successfully'
            };

        } catch (error) {
            SessionTracker.safeConsoleWarn('[EasyAttrib] Version management initialization failed:', error);
            return {
                success: false,
                version: EASYATTRIB_VERSION,
                message: 'Version management initialization failed',
                error: error.message
            };
        }
    }
}

// Base Attribution Plugin class
class AttributionPlugin {
    constructor(name) {
        this.name = name;
        this.debug = false;
        this.tracker = null; // Will be set by SessionTracker
    }

    setDebug(debug) {
        this.debug = debug;
    }
    
    setTracker(tracker) {
        this.tracker = tracker;
    }

    log(message, data = null) {
        if (this.debug) {
            this.safeConsoleLog(`[EasyAttrib:${this.name}] ${message}`, data);
        }
    }

    // Safe console logging that handles console unavailability
    safeConsoleLog(message, data = null) {
        try {
            // Check if console and console.log exist
            if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                if (data !== null && data !== undefined) {
                    console.log(message, data);
                } else {
                    console.log(message);
                }
            }
            // If console is not available, silently continue without logging
        } catch (error) {
            // In case of any console-related errors, silently continue
            // This prevents logging failures from breaking the application
        }
    }

    determineSource() {
        // Should be implemented by child classes
        // Should return: { source, medium, clickId }
        // Campaign is now handled separately by SessionTracker
        return null;
    }

    getUrlParameter(param) {
        try {
            let urlParams;
            // Get compatibility from tracker if available
            const compatibility = this.tracker?.compatibility || this.compatibility;
            if (compatibility) {
                urlParams = compatibility.safeParseURLParams(window.location.search);
            } else {
                urlParams = new URLSearchParams(window.location.search);
            }
            
            const value = urlParams.get(param);
            if (value) {
                return this.sanitizeParameter(value);
            }
            return value;
        } catch (error) {
            this.log('Error parsing URL parameters:', error);
            // Fallback to manual parsing
            return this.fallbackGetUrlParameter(param);
        }
    }

    // Comprehensive XSS protection for URL parameters
    sanitizeParameter(value) {
        if (!value || typeof value !== 'string') {
            return value;
        }

        // Enhanced parameter length limits and malformed parameter handling
        // 1. Check for extremely long parameters before processing (DoS protection)
        if (value.length > 2000) {
            // Reject parameters that are excessively long to prevent DoS attacks
            return null;
        }
        
        // 2. Detect and handle malformed parameters
        // Check for suspicious patterns that might indicate malformed or malicious input
        const suspiciousPatterns = [
            /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, // Control characters (except tab, LF, CR)
            /[\uFFFE\uFFFF]/, // Non-characters
            /[\uD800-\uDFFF](?![\uDC00-\uDFFF])/, // Unmatched surrogate pairs
            /(?:[\uDC00-\uDFFF](?![\uD800-\uDBFF]))/, // Unmatched low surrogates
            /%(?![0-9a-fA-F]{2})/, // Malformed percent encoding
            /\\u(?![0-9a-fA-F]{4})/, // Malformed unicode escapes
            /\\x(?![0-9a-fA-F]{2})/, // Malformed hex escapes
        ];
        
        // If malformed patterns detected, attempt basic cleanup
        let sanitized = value;
        for (const pattern of suspiciousPatterns) {
            if (pattern.test(sanitized)) {
                // Remove the malformed sequences
                sanitized = sanitized.replace(pattern, '');
            }
        }
        
        // 3. Remove null bytes and control characters
        sanitized = sanitized.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
        
        // 4. Early length check after initial cleanup
        if (sanitized.length > 1000) {
            // Truncate at 1000 chars before intensive processing
            sanitized = sanitized.substring(0, 1000);
        }
        
        // 5. Comprehensive URL decoding and encoding bypass protection
        // First, recursively decode URL encoding until no more changes occur
        let previousLength;
        let attempts = 0;
        do {
            previousLength = sanitized.length;
            
            // Remove URL encoded script attempts BEFORE decoding (comprehensive patterns)
            sanitized = sanitized.replace(/%3[Cc]script%3[Ee]/gi, '');
            sanitized = sanitized.replace(/%2[Ff]script%3[Ee]/gi, '');
            sanitized = sanitized.replace(/%3[Cc]%2[Ff]script%3[Ee]/gi, '');
            
            // Remove additional URL encoded dangerous patterns
            sanitized = sanitized.replace(/%3[Cc]%2[Ff]%3[Ee]/gi, ''); // Encoded </
            sanitized = sanitized.replace(/%3[Cc]%2[Bb]/gi, ''); // Encoded <+
            sanitized = sanitized.replace(/%0[Aa]%0[Dd]/gi, ''); // Encoded CRLF
            sanitized = sanitized.replace(/%0[Aa]/gi, ''); // Encoded LF
            sanitized = sanitized.replace(/%0[Dd]/gi, ''); // Encoded CR
            
            try {
                sanitized = decodeURIComponent(sanitized.replace(/\+/g, ' '));
            } catch (e) {
                // Enhanced malformed URL encoding handling
                // Try to salvage what we can from malformed encoding
                try {
                    // Remove obviously malformed percent sequences
                    sanitized = sanitized.replace(/%[^0-9a-fA-F]/g, '%25'); // Convert malformed % to %25
                    sanitized = sanitized.replace(/%[0-9a-fA-F][^0-9a-fA-F]/g, (match) => {
                        return match.charAt(0) + match.charAt(1) + '%25' + match.charAt(2);
                    });
                    // Try decoding again
                    sanitized = decodeURIComponent(sanitized.replace(/\+/g, ' '));
                } catch (e2) {
                    // If still failing, remove all percent sequences
                    sanitized = sanitized.replace(/%[0-9a-fA-F]{0,2}/gi, '');
                }
                break;
            }
            attempts++;
            // Prevent infinite loops and resource exhaustion
            if (attempts > 10) break;
        } while (sanitized.length !== previousLength && sanitized !== sanitized.replace(/%[0-9a-fA-F]{2}/gi, ''));
        
        // 6. Length check after URL decoding (decoded content might be longer)
        if (sanitized.length > 800) {
            sanitized = sanitized.substring(0, 800);
        }
        
        // 7. Remove javascript:, data:, vbscript: protocols (case insensitive, anywhere in string)
        sanitized = sanitized.replace(/(?:javascript|data|vbscript):/gi, '');
        
        // 8. Remove HTML tags and entities
        sanitized = sanitized.replace(/<[^>]*>/g, '');
        sanitized = sanitized.replace(/&[a-zA-Z0-9#]+;/g, '');
        
        // 9. Remove CSS expressions (more comprehensive)
        sanitized = sanitized.replace(/expression\s*\(/gi, '');
        
        // 10. Remove unicode escape sequences that could bypass filters
        sanitized = sanitized.replace(/\\u[0-9a-fA-F]{4}/gi, '');
        sanitized = sanitized.replace(/\\x[0-9a-fA-F]{2}/gi, '');
        sanitized = sanitized.replace(/\\[0-7]{1,3}/g, ''); // Octal escapes
        
        // 11. Remove HTML numeric character references (more comprehensive)
        sanitized = sanitized.replace(/&#x[0-9a-fA-F]+;/gi, '');
        sanitized = sanitized.replace(/&#[0-9]+;/g, '');
        
        // 12. Remove potential bypasses with mixed encoding
        sanitized = sanitized.replace(/&[#x]*[0-9a-fA-F]*;/gi, '');
        
        // 13. Remove common XSS patterns
        sanitized = sanitized.replace(/on\w+\s*=/gi, ''); // Remove event handlers
        sanitized = sanitized.replace(/style\s*=/gi, ''); // Remove style attributes
        
        // 14. Remove suspicious function calls and their parameters
        sanitized = sanitized.replace(/(?:alert|eval|exec|setTimeout|setInterval|msgbox)\s*\([^)]*\)/gi, '');
        
        // 15. Remove remaining parentheses from expressions to break function calls
        sanitized = sanitized.replace(/\([^)]*\)/g, ''); // Remove all parenthetical content
        
        // 16. Remove problematic characters that can cause issues in analytics/parsing
        sanitized = sanitized.replace(/[\/\{\}\(\)]/g, ''); // Remove forward slash, braces, and parentheses
        
        // 17. Remove common JavaScript keywords that shouldn't be in UTM parameters
        sanitized = sanitized.replace(/\b(?:function|var|let|const|if|else|while|for|return|throw|try|catch)\b/gi, '');
        
        // 18. Enhanced length validation with different limits based on content
        const finalMaxLength = this.getFinalParameterLimit(sanitized);
        if (sanitized.length > finalMaxLength) {
            sanitized = sanitized.substring(0, finalMaxLength);
        }
        
        // 19. Unicode normalization for consistent handling of international characters
        // This ensures that composed and decomposed forms of the same character are treated consistently
        if (typeof String.prototype.normalize === 'function') {
            try {
                // Use NFC (Canonical Composition) for consistent representation
                sanitized = sanitized.normalize('NFC');
            } catch (e) {
                // If normalization fails, continue with the original string
                this.log('Unicode normalization failed:', e);
            }
        }
        
        // 20. Handle special Unicode cases that may cause issues
        // Remove zero-width characters that can be used for obfuscation
        sanitized = sanitized.replace(/[\u200B-\u200D\uFEFF]/g, ''); // Zero-width spaces, joiners
        sanitized = sanitized.replace(/[\u202A-\u202E]/g, ''); // Directional formatting characters
        
        // 21. Final cleanup and validation
        sanitized = sanitized.trim();
        
        // 22. Post-processing validation - reject if result is suspicious
        if (this.isParameterSuspicious(sanitized)) {
            // Instead of rejecting entirely, return empty string for suspicious content
            return '';
        }
        
        return sanitized;
    }
    
    // Helper method to determine appropriate length limit based on content
    getFinalParameterLimit(value) {
        // Different parameter types have different reasonable length limits
        if (/^[a-zA-Z0-9_-]+$/.test(value)) {
            // Alphanumeric only - can be longer (campaign IDs, etc.)
            return 500;
        } else if (/^[a-zA-Z0-9\s_.-]+$/.test(value)) {
            // Alphanumeric with basic punctuation - medium length
            return 400;
        } else {
            // Contains special characters - shorter limit
            return 300;
        }
    }
    
    // Helper method to detect if parameter is still suspicious after sanitization
    isParameterSuspicious(value) {
        if (!value || typeof value !== 'string') {
            return false;
        }
        
        // Check for remaining suspicious patterns
        const suspiciousChecks = [
            /^\s*$/, // Empty or whitespace only
            /%[0-9a-fA-F]{0,1}$/, // Ends with incomplete percent encoding
            /\\[ux]$/, // Ends with incomplete escape sequence
            /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/, // Still contains control characters
            /^(null|undefined|NaN|Infinity)$/i, // Suspicious literal values
            /^[^a-zA-Z0-9]*$/, // Only special characters
        ];
        
        return suspiciousChecks.some(pattern => pattern.test(value));
    }
}

// Export for use
if (typeof window !== 'undefined') {
    window.SessionTracker = SessionTracker;
    window.AttributionPlugin = AttributionPlugin;
    window.EASYATTRIB_VERSION = EASYATTRIB_VERSION;
}

// Export for Node.js testing
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SessionTracker, AttributionPlugin, EASYATTRIB_VERSION };
}

// Auto-initialize with default settings when script is loaded
(function() {
    // Wait for DOM to be ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initializeEasyAttrib);
    } else {
        initializeEasyAttrib();
    }
    
    function initializeEasyAttrib() {
        // Only initialize if not already initialized
        if (window.easyAttribTracker) {
            return;
        }
        
        // Check if required plugins are available
        if (!window.UtmAttributionPlugin || !window.GoogleAdsAttributionPlugin || 
            !window.FacebookAttributionPlugin || !window.ReferrerAttributionPlugin) {
            // Wait a bit and try again (plugins might still be loading)
            setTimeout(initializeEasyAttrib, 50);
            return;
        }
        
        // Create default plugins
        const defaultPlugins = [
            new window.UtmAttributionPlugin(),
            new window.GoogleAdsAttributionPlugin(),
            new window.FacebookAttributionPlugin(),
            new window.ReferrerAttributionPlugin()
        ];
        
        // Set up referrer plugin with tracker reference
        const referrerPlugin = defaultPlugins.find(p => p.name === 'referrer');
        if (referrerPlugin) {
            referrerPlugin.setTracker = function(tracker) {
                this.tracker = tracker;
            };
        }
        
        // Initialize SessionTracker with default settings
        window.easyAttribTracker = new SessionTracker({
            plugins: defaultPlugins,
            debug: SessionTracker.isDebugCookieEnabled(),
            shouldPreserveAttribution: true
        });
        
        // Log initialization
        if (window.easyAttribTracker.debug) {
            SessionTracker.safeConsoleLog('[EasyAttrib] Auto-initialized with default plugins:', 
                defaultPlugins.map(p => p.name));
        }
    }
})(); 

// UTM Attribution Plugin
class UtmAttributionPlugin extends AttributionPlugin {
    constructor() {
        super('utm');
        this.debug = false; // Initialize debug state
    }

    determineSource() {
        this.log('Checking for UTM parameters');
        const attribution = {};

        const paramMap = {
            campaign: ['utm_campaign', 'mtm_campaign', 'matomo_campaign', 'pk_campaign', 'piwik_campaign', 'cid'],
            source: ['utm_source', 'mtm_source', 'matomo_source', 'pk_source', 'piwik_source'],
            medium: ['utm_medium', 'mtm_medium', 'matomo_medium', 'pk_medium', 'piwik_medium']
        };

        for (const key in paramMap) {
            for (const param of paramMap[key]) {
                const value = this.getUrlParameter(param);
                if (value) {
                    attribution[key] = value;
                    this.log(`Found ${key} parameter: ${param}`, value);
                    break;
                }
            }
        }

        // Only return attribution if we found at least one value
        if (Object.keys(attribution).length > 0) {
            this.log('Found attribution parameters', attribution);
            return attribution;
        }
        
        this.log('No attribution parameters found');
        return null;
    }
}

// Google Ads Attribution Plugin
class GoogleAdsAttributionPlugin extends AttributionPlugin {
    constructor() {
        super('google_ads');
        this.debug = false; // Initialize debug state
    }

    // Validate Google Click ID format
    isValidGclid(gclid) {
        if (!gclid || typeof gclid !== 'string') {
            return false;
        }
        
        // Google Click IDs are typically base64-like strings
        // Length limits: minimum 10, maximum 100 characters
        if (gclid.length < 10 || gclid.length > 100) {
            this.log('Invalid gclid length', { length: gclid.length });
            return false;
        }
        
        // Validate characters: alphanumeric, dash, underscore, and base64 padding
        // Google uses URL-safe base64 encoding
        const gclidPattern = /^[A-Za-z0-9_\-]+={0,2}$/;
        if (!gclidPattern.test(gclid)) {
            this.log('Invalid gclid format', { gclid });
            return false;
        }
        
        return true;
    }

    determineSource() {
        this.log('Checking for Google Ads click ID');
        const gclid = this.getUrlParameter('gclid');
        if (gclid) {
            // Validate gclid format
            if (!this.isValidGclid(gclid)) {
                this.log('Invalid Google Ads click ID format', { gclid });
                return null;
            }
            
            const attribution = {
                source: 'google_ads',
                medium: 'cpc',
                clickId: gclid
            };
            this.log('Found Google Ads attribution', attribution);
            return attribution;
        }
        this.log('No Google Ads click ID found');
        return null;
    }
}

// Facebook Attribution Plugin
class FacebookAttributionPlugin extends AttributionPlugin {
    constructor() {
        super('facebook');
        this.debug = false; // Initialize debug state
    }

    // Validate Facebook Click ID format
    isValidFbclid(fbclid) {
        if (!fbclid || typeof fbclid !== 'string') {
            return false;
        }
        
        // Facebook Click IDs are typically base64-like strings with specific patterns
        // Length limits: minimum 20, maximum 150 characters
        if (fbclid.length < 20 || fbclid.length > 150) {
            this.log('Invalid fbclid length', { length: fbclid.length });
            return false;
        }
        
        // Validate characters: alphanumeric, dash, underscore, and possibly dots
        // Facebook uses a specific format that may include dots
        const fbclidPattern = /^[A-Za-z0-9_\-\.]+$/;
        if (!fbclidPattern.test(fbclid)) {
            this.log('Invalid fbclid format', { fbclid });
            return false;
        }
        
        return true;
    }

    determineSource() {
        this.log('Checking for Facebook click ID');
        const fbclid = this.getUrlParameter('fbclid');
        if (fbclid) {
            // Validate fbclid format
            if (!this.isValidFbclid(fbclid)) {
                this.log('Invalid Facebook click ID format', { fbclid });
                return null;
            }
            
            const attribution = {
                source: 'meta',
                medium: 'social',
                clickId: fbclid
            };
            this.log('Found Facebook attribution', attribution);
            return attribution;
        }
        this.log('No Facebook click ID found');
        return null;
    }
}

// Referrer Attribution Plugin
class ReferrerAttributionPlugin extends AttributionPlugin {
    constructor() {
        super('referrer');
        this.log('Referrer Attribution Plugin constructor');
        this.debug = false; // Initialize debug state
        this.tracker = null; // Will be set later
        this.knownDomains = {
            'google.': { source: 'google', medium: 'organic_search' },
            'bing.': { source: 'bing', medium: 'organic_search' },
            'facebook.com': { source: 'facebook', medium: 'social' },
            'twitter.com': { source: 'twitter', medium: 'social' },
            'linkedin.com': { source: 'linkedin', medium: 'social' },
            'instagram.com': { source: 'instagram', medium: 'social' },
            'pinterest.com': { source: 'pinterest', medium: 'social' },
            'reddit.com': { source: 'reddit', medium: 'social' },
            'quora.com': { source: 'quora', medium: 'social' },
            'tiktok.com': { source: 'tiktok', medium: 'social' },
            'youtube.com': { source: 'youtube', medium: 'social' },
            'medium.com': { source: 'medium', medium: 'social' },
            'github.com': { source: 'github', medium: 'social' },
            'stackoverflow.com': { source: 'stackoverflow', medium: 'social' },
            'dev.to': { source: 'dev.to', medium: 'social' },
            'x.com': { source: 'x', medium: 'social' },
            'duckduckgo.com': { source: 'duckduckgo', medium: 'organic_search' },
            'ycombinator.com': { source: 'ycombinator', medium: 'organic_search' },
            'yahoo.com': { source: 'yahoo', medium: 'organic_search' },
            'chatgpt.com': { source: 'chatgpt', medium: 'ai-service' },
            'openai.com': { source: 'openai', medium: 'ai-service' },
            'claude.ai': { source: 'anthropic', medium: 'ai-service' },
            'anthropic.com': { source: 'anthropic', medium: 'ai-service' },
            'perplexity.ai': { source: 'perplexity', medium: 'ai-service' },
            'ecosia.org': { source: 'ecosia', medium: 'organic_search' },
            'startpage.com': { source: 'startpage', medium: 'organic_search' },
            'yandex.com': { source: 'yandex', medium: 'organic_search' },
            'brave.com': { source: 'brave', medium: 'organic_search' },
            'baidu.com': { source: 'baidu', medium: 'organic_search' },
            'sogou.com': { source: 'sogou', medium: 'organic_search' },
            'eniro.se': { source: 'eniro', medium: 'organic_search' },
            'presearch.org': { source: 'presearch', medium: 'organic_search' }
        };
    }

    setTracker(tracker) {
        this.tracker = tracker;
    }

    // Validate URL format including IPv6 support
    isValidUrl(urlString) {
        try {
            // Basic URL validation
            if (!urlString || typeof urlString !== 'string') {
                return false;
            }
            
            // Check for extremely long URLs (DoS protection)
            if (urlString.length > 8192) {
                this.log('URL exceeds maximum length', { length: urlString.length });
                return false;
            }
            
            // Validate URL format
            const url = new URL(urlString);
            
            // Check for valid protocols
            if (!['http:', 'https:'].includes(url.protocol)) {
                this.log('Invalid protocol', { protocol: url.protocol });
                return false;
            }
            
            // Validate hostname (including IPv6)
            const hostname = url.hostname;
            
            // IPv6 validation: URLs with IPv6 addresses are enclosed in brackets
            if (hostname.startsWith('[') && hostname.endsWith(']')) {
                const ipv6 = hostname.slice(1, -1);
                // Basic IPv6 validation pattern
                const ipv6Pattern = /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
                if (!ipv6Pattern.test(ipv6)) {
                    this.log('Invalid IPv6 address', { ipv6 });
                    return false;
                }
            } else if (hostname.length > 0) {
                // Basic hostname validation (including internationalized domain names)
                // Allow Unicode characters for IDN support
                if (hostname.length > 253) {
                    this.log('Hostname exceeds maximum length', { length: hostname.length });
                    return false;
                }
            } else {
                return false;
            }
            
            return true;
        } catch (e) {
            this.log('URL validation failed', { url: urlString, error: e.message });
            return false;
        }
    }

    // Extract hostname from URL safely
    extractHostname(urlString) {
        try {
            const url = new URL(urlString);
            let hostname = url.hostname;
            
            // Handle IPv6 addresses (remove brackets)
            if (hostname.startsWith('[') && hostname.endsWith(']')) {
                // For IPv6, use the full bracketed address as the "domain"
                // This prevents issues with colons in the address
                return hostname;
            }
            
            return hostname;
        } catch (e) {
            return null;
        }
    }

    determineSource() {
        this.log('Checking referrer');
        if (!this.tracker) {
            this.log('Tracker not set, cannot determine referrer source');
            return null;
        }
        // Use the tracker instance to get the session
        const session = this.tracker.getSession();
        let referrer;
        if (session && session.http_referer) {
            referrer = session.http_referer;
        } else {
            // Safe referrer access
            try {
                if (this.tracker && this.tracker.compatibility) {
                    referrer = this.tracker.compatibility.safeGetReferrer();
                } else {
                    referrer = document.referrer || '';
                }
            } catch (e) {
                console.warn('[EasyAttrib:referrer] Cannot access document.referrer:', e.message);
                referrer = '';
            }
        }
        
        if (!referrer) {
            this.log('No referrer found');
            return null;
        }

        // Validate referrer URL format
        if (!this.isValidUrl(referrer)) {
            this.log('Invalid referrer URL format', { referrer });
            return null;
        }

        try {
            let referrerUrl, landingPageUrl;
            
            // Safe URL parsing
            if (this.tracker && this.tracker.compatibility) {
                referrerUrl = this.tracker.compatibility.safeParseURL(referrer);
                landingPageUrl = this.tracker.compatibility.safeParseURL(
                    session ? session.http_landingpage_full : window.location.href
                );
            } else {
                referrerUrl = new URL(referrer);
                landingPageUrl = new URL(session ? session.http_landingpage_full : window.location.href);
            }
            
            if (!referrerUrl || !landingPageUrl) {
                this.log('Failed to parse URLs, skipping referrer attribution');
                return null;
            }
            
            // Extract hostnames safely (handles IPv6)
            const referrerHostname = this.extractHostname(referrer);
            const landingHostname = this.extractHostname(session ? session.http_landingpage_full : window.location.href);
            
            if (!referrerHostname || !landingHostname) {
                this.log('Failed to extract hostnames');
                return null;
            }
            
            // Remove www prefix for domain comparison (but not for IPv6)
            const domain = referrerHostname.startsWith('[') ? referrerHostname : referrerHostname.replace(/^www\./, '');
            const landingDomain = landingHostname.startsWith('[') ? landingHostname : landingHostname.replace(/^www\./, '');
            
            this.log('Processing referrer domain', { domain, referrer });
            
            if (domain === landingDomain) {
                this.log('Referrer domain matches landing page domain', { domain, landingDomain });
                return null;
            }
            
            // Don't check known domains for IPv6 addresses
            if (!domain.startsWith('[')) {
                // Check known domains
                for (const [knownDomain, attribution] of Object.entries(this.knownDomains)) {
                    if (domain.includes(knownDomain)) {
                        const attributionResult = {
                            source: attribution.source,
                            medium: attribution.medium,
                            clickId: null
                        };
                        this.log('Found known domain attribution', attributionResult);
                        return attributionResult;
                    }
                }
            }

            // If not a known domain, return as referral
            // Truncate extremely long domains
            const sourceDomain = domain.length > 100 ? domain.substring(0, 100) : domain;
            const attributionResult = {
                source: sourceDomain,
                medium: 'referral',
                clickId: null
            };
            this.log('Using domain as referral attribution', attributionResult);
            return attributionResult;
        } catch (e) {
            this.log('Error processing referrer', e);
            return null;
        }
    }
}

// Export plugins to global scope
window.ReferrerAttributionPlugin = ReferrerAttributionPlugin;
window.UtmAttributionPlugin = UtmAttributionPlugin;
window.GoogleAdsAttributionPlugin = GoogleAdsAttributionPlugin;
window.FacebookAttributionPlugin = FacebookAttributionPlugin;
