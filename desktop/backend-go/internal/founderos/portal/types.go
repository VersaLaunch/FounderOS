package portal

// The agent API's answers, field for field (the Portal's docs/agent-api.md and
// its example answers, copied to testdata/agent-api). Names keep the Portal's
// own camelCase so a re-encoded answer is the answer the Portal sent.
//
// A field the Portal may send as null is a pointer, so null survives the round
// trip. Times stay strings: the Portal writes ISO UTC with milliseconds and a
// time.Time would rewrite them. Money is whole cents. TestTypesRoundTrip proves
// every example decodes with no unknown field and re-encodes to the same JSON.

// One is a single-item answer.
type One[T any] struct {
	Data T      `json:"data"`
	AsOf string `json:"asOf"`
}

// List is a list answer with its page.
type List[T any] struct {
	Data []T    `json:"data"`
	Page Page   `json:"page"`
	AsOf string `json:"asOf"`
}

// Page is a list answer's paging. NextOffset is null on the last page.
type Page struct {
	Limit      int  `json:"limit"`
	Offset     int  `json:"offset"`
	NextOffset *int `json:"nextOffset"`
}

// ---- health ----

// Health is GET /health: the key works, and the routes the Portal serves.
type Health struct {
	OK      bool     `json:"ok"`
	Version string   `json:"version"`
	Routes  []string `json:"routes"`
}

// ---- clients and projects ----

// MonthlyPrice is a subscription's monthly amount from the Portal's daily copy
// of Stripe (list price, no discounts).
type MonthlyPrice struct {
	Cents        int64   `json:"cents"`
	Currency     *string `json:"currency"`
	StripeStatus *string `json:"stripeStatus"`
	PeriodEnd    *string `json:"periodEnd"`
	CapturedAt   *string `json:"capturedAt"`
}

// Billing is a project's billing state.
type Billing struct {
	Status               *string       `json:"status"`
	Bucket               *string       `json:"bucket"`
	Method               *string       `json:"method"`
	BilledUnderProjectID *string       `json:"billedUnderProjectId"`
	MonthlyPrice         *MonthlyPrice `json:"monthlyPrice"`
}

// Project is one project as a client's roster entry lists it.
type Project struct {
	ID        string  `json:"id"`
	Name      *string `json:"name"`
	ClientID  *string `json:"clientId"`
	Stage     *string `json:"stage"`
	SiteURL   *string `json:"siteUrl"`
	CreatedAt *string `json:"createdAt"`
	Billing   Billing `json:"billing"`
}

// ProjectSummary is one entry of GET /projects.
type ProjectSummary struct {
	Project
	ClientName      *string `json:"clientName"`
	UpdatedAt       *string `json:"updatedAt"`
	OpenTaskCount   int     `json:"openTaskCount"`
	OpenTicketCount int     `json:"openTicketCount"`
}

// SiteCheck is the site monitor's last answer.
type SiteCheck struct {
	Status    *string `json:"status"`
	CheckedAt *string `json:"checkedAt"`
}

// ProjectTask is an open task on the Portal's admin board.
type ProjectTask struct {
	ID             string  `json:"id"`
	Title          *string `json:"title"`
	Status         *string `json:"status"`
	Priority       *string `json:"priority"`
	Blocked        bool    `json:"blocked"`
	ProjectedOn    *string `json:"projectedOn"`
	AssignedToName *string `json:"assignedToName"`
	CreatedAt      *string `json:"createdAt"`
	UpdatedAt      *string `json:"updatedAt"`
}

// ProjectDetail is GET /projects/:id.
type ProjectDetail struct {
	ProjectSummary
	Features         []string      `json:"features"`
	Site             *SiteCheck    `json:"site"`
	OpenTasksHasMore bool          `json:"openTasksHasMore"`
	OpenTasks        []ProjectTask `json:"openTasks"`
}

// ClientSummary is one entry of GET /clients (the roster).
type ClientSummary struct {
	ID                     string    `json:"id"`
	Name                   *string   `json:"name"`
	Company                *string   `json:"company"`
	AccountStatus          *string   `json:"accountStatus"`
	CreatedAt              *string   `json:"createdAt"`
	Projects               []Project `json:"projects"`
	OpenTicketCount        int       `json:"openTicketCount"`
	TicketsAwaitingVersa   int       `json:"ticketsAwaitingVersa"`
	OpenFailedPaymentCount int       `json:"openFailedPaymentCount"`
}

// SavedContact is one of a client's saved extra contacts.
type SavedContact struct {
	ID           string  `json:"id"`
	Name         *string `json:"name"`
	Email        *string `json:"email"`
	Phone        *string `json:"phone"`
	Relationship *string `json:"relationship"`
}

// OpenTicket is an open ticket as a client's page lists it.
type OpenTicket struct {
	ID          string  `json:"id"`
	Subject     *string `json:"subject"`
	Type        *string `json:"type"`
	Status      *string `json:"status"`
	Priority    *string `json:"priority"`
	ProjectID   *string `json:"projectId"`
	AgeDays     *int    `json:"ageDays"`
	Turn        *string `json:"turn"`
	WaitingDays *int    `json:"waitingDays"`
}

// FailedPayment is an open invoice whose payment failed.
type FailedPayment struct {
	ProjectID      *string `json:"projectId"`
	ProjectName    *string `json:"projectName"`
	ClientID       *string `json:"clientId"`
	AmountDueCents *int64  `json:"amountDueCents"`
	Currency       *string `json:"currency"`
	AttemptCount   *int    `json:"attemptCount"`
	DeclineCode    *string `json:"declineCode"`
	IsFinal        bool    `json:"isFinal"`
	RequiresAction bool    `json:"requiresAction"`
	NextAttemptAt  *string `json:"nextAttemptAt"`
	Acknowledged   bool    `json:"acknowledged"`
	FailedAt       *string `json:"failedAt"`
}

// ChannelDates is the newest message each way on one channel.
type ChannelDates struct {
	LastInboundAt  *string `json:"lastInboundAt"`
	LastOutboundAt *string `json:"lastOutboundAt"`
}

// MeetingDates is the meetings channel: the last held and the next booked.
type MeetingDates struct {
	LastHeldAt      *string `json:"lastHeldAt"`
	NextScheduledAt *string `json:"nextScheduledAt"`
}

// Channels is contact by channel. A channel that couldn't be read, or that
// doesn't apply (texts for one project), is null.
type Channels struct {
	Tickets     *ChannelDates `json:"tickets"`
	ProjectChat *ChannelDates `json:"projectChat"`
	Texts       *ChannelDates `json:"texts"`
	Meetings    *MeetingDates `json:"meetings"`
}

// LastContact is the latest inbound and outbound contact, dates only.
type LastContact struct {
	LastInboundAt     *string  `json:"lastInboundAt"`
	LastOutboundAt    *string  `json:"lastOutboundAt"`
	LastContactAt     *string  `json:"lastContactAt"`
	DaysSinceInbound  *int     `json:"daysSinceInbound"`
	DaysSinceOutbound *int     `json:"daysSinceOutbound"`
	DaysSinceContact  *int     `json:"daysSinceContact"`
	Channels          Channels `json:"channels"`
	Unavailable       []string `json:"unavailable"`
}

// DealStage is a deal's stage.
type DealStage struct {
	ID   string  `json:"id"`
	Name *string `json:"name"`
	Won  bool    `json:"won"`
	Lost bool    `json:"lost"`
}

// Deal is a deal sold, or being sold, to a client or lead.
type Deal struct {
	ID                  string     `json:"id"`
	Title               *string    `json:"title"`
	Stage               *DealStage `json:"stage"`
	ValueCents          *int64     `json:"valueCents"`
	RecurringValueCents *int64     `json:"recurringValueCents"`
	SetupFeeCents       *int64     `json:"setupFeeCents"`
	SetupFeeLabel       *string    `json:"setupFeeLabel"`
	ExpectedCloseOn     *string    `json:"expectedCloseOn"`
	ClosedAt            *string    `json:"closedAt"`
	CreatedAt           *string    `json:"createdAt"`
}

// ClientDetail is GET /clients/:id. It is the only answer with email
// addresses and phone numbers.
type ClientDetail struct {
	ID                   string          `json:"id"`
	Name                 *string         `json:"name"`
	Company              *string         `json:"company"`
	Email                *string         `json:"email"`
	Phone                *string         `json:"phone"`
	SMSOptOut            bool            `json:"smsOptOut"`
	AccountStatus        *string         `json:"accountStatus"`
	CreatedAt            *string         `json:"createdAt"`
	Contacts             []SavedContact  `json:"contacts"`
	Projects             []Project       `json:"projects"`
	OpenTicketCount      int             `json:"openTicketCount"`
	TicketsAwaitingVersa int             `json:"ticketsAwaitingVersa"`
	OpenTickets          []OpenTicket    `json:"openTickets"`
	FailedPayments       []FailedPayment `json:"failedPayments"`
	LastContact          *LastContact    `json:"lastContact"`
	Deals                []Deal          `json:"deals"`
}

// ---- tickets ----

// Ticket is one entry of GET /tickets. No message text.
type Ticket struct {
	ID                string  `json:"id"`
	Subject           *string `json:"subject"`
	Type              *string `json:"type"`
	Status            *string `json:"status"`
	Priority          *string `json:"priority"`
	Severity          *string `json:"severity"`
	ClientID          *string `json:"clientId"`
	OpenedByID        *string `json:"openedById"`
	OpenedByName      *string `json:"openedByName"`
	ProjectID         *string `json:"projectId"`
	ProjectName       *string `json:"projectName"`
	AssignedToName    *string `json:"assignedToName"`
	CreatedAt         *string `json:"createdAt"`
	AgeDays           *int    `json:"ageDays"`
	LastClientReplyAt *string `json:"lastClientReplyAt"`
	LastVersaReplyAt  *string `json:"lastVersaReplyAt"`
	Turn              *string `json:"turn"`
	WaitingSince      *string `json:"waitingSince"`
	WaitingDays       *int    `json:"waitingDays"`
	ResolvedAt        *string `json:"resolvedAt"`
	ClosedAt          *string `json:"closedAt"`
}

// TicketMessage is one message of a ticket, newest first. Internal notes are
// never included; text is cut at 2,000 characters (Truncated).
type TicketMessage struct {
	ID         string  `json:"id"`
	From       *string `json:"from"`
	Automated  bool    `json:"automated"`
	SenderName *string `json:"senderName"`
	Text       *string `json:"text"`
	Truncated  bool    `json:"truncated"`
	At         *string `json:"at"`
	EditedAt   *string `json:"editedAt"`
}

// TicketDetail is GET /tickets/:id.
type TicketDetail struct {
	Ticket
	Messages        []TicketMessage `json:"messages"`
	MessagesHasMore bool            `json:"messagesHasMore"`
}

// ---- leads ----

// LeadTouch is the newest call, meeting, email or text with a lead.
type LeadTouch struct {
	Type    *string `json:"type"`
	At      *string `json:"at"`
	DaysAgo *int    `json:"daysAgo"`
}

// LeadTask is an open CRM task on a lead.
type LeadTask struct {
	ID             string  `json:"id"`
	Title          *string `json:"title"`
	Type           *string `json:"type"`
	Priority       *string `json:"priority"`
	DueAt          *string `json:"dueAt"`
	Overdue        bool    `json:"overdue"`
	AssignedToName *string `json:"assignedToName"`
}

// OpenDealStage is an open deal's stage.
type OpenDealStage struct {
	ID   string  `json:"id"`
	Name *string `json:"name"`
}

// OpenDeal is a lead's newest open deal.
type OpenDeal struct {
	ID                  string         `json:"id"`
	Title               *string        `json:"title"`
	Stage               *OpenDealStage `json:"stage"`
	ValueCents          *int64         `json:"valueCents"`
	RecurringValueCents *int64         `json:"recurringValueCents"`
	ExpectedCloseOn     *string        `json:"expectedCloseOn"`
}

// Lead is one entry of GET /leads.
type Lead struct {
	ID                string     `json:"id"`
	Name              *string    `json:"name"`
	Company           *string    `json:"company"`
	Status            *string    `json:"status"`
	Source            *string    `json:"source"`
	AssignedToName    *string    `json:"assignedToName"`
	CreatedAt         *string    `json:"createdAt"`
	LastActivityAt    *string    `json:"lastActivityAt"`
	DaysSinceActivity *int       `json:"daysSinceActivity"`
	LastTouch         *LeadTouch `json:"lastTouch"`
	NextStep          *LeadTask  `json:"nextStep"`
	OpenDeal          *OpenDeal  `json:"openDeal"`
}

// LeadActivity is one logged activity's kind and time, never its text.
type LeadActivity struct {
	Type   *string `json:"type"`
	At     *string `json:"at"`
	ByName *string `json:"byName"`
}

// LeadDetail is GET /leads/:id.
type LeadDetail struct {
	Lead
	Website        *string        `json:"website"`
	Deals          []Deal         `json:"deals"`
	OpenTasks      []LeadTask     `json:"openTasks"`
	RecentActivity []LeadActivity `json:"recentActivity"`
}

// ---- billing ----

// Subscription is one subscription in the monthly recurring revenue.
type Subscription struct {
	SubscriptionID *string `json:"subscriptionId"`
	ProjectID      *string `json:"projectId"`
	ProjectName    *string `json:"projectName"`
	ClientID       *string `json:"clientId"`
	MonthlyCents   *int64  `json:"monthlyCents"`
	StripeStatus   *string `json:"stripeStatus"`
	CountedInMRR   bool    `json:"countedInMrr"`
}

// MRR is the monthly recurring revenue from the newest day of the Portal's
// copy of Stripe.
type MRR struct {
	Available            bool           `json:"available"`
	PeriodEnd            *string        `json:"periodEnd"`
	CapturedAt           *string        `json:"capturedAt"`
	Currency             *string        `json:"currency"`
	TotalCents           *int64         `json:"totalCents"`
	SubscriptionsCounted *int           `json:"subscriptionsCounted"`
	CountedStatuses      []string       `json:"countedStatuses"`
	Subscriptions        []Subscription `json:"subscriptions"`
	SubscriptionsHasMore bool           `json:"subscriptionsHasMore"`
}

// FailedInvoice is a failed payment in the billing summary, with its invoice.
type FailedInvoice struct {
	FailedPayment
	InvoiceID *string `json:"invoiceId"`
}

// FailedPayments is the billing summary's open failed invoices.
type FailedPayments struct {
	OpenInvoiceCount int             `json:"openInvoiceCount"`
	TotalDueCents    int64           `json:"totalDueCents"`
	Items            []FailedInvoice `json:"items"`
	ItemsHasMore     bool            `json:"itemsHasMore"`
}

// AtRiskProject is a project whose own billing is past due, incomplete or
// paused.
type AtRiskProject struct {
	ProjectID     *string `json:"projectId"`
	ProjectName   *string `json:"projectName"`
	ClientID      *string `json:"clientId"`
	BillingStatus *string `json:"billingStatus"`
	StatusSince   *string `json:"statusSince"`
}

// BillingSummary is GET /billing/summary.
type BillingSummary struct {
	MRR                   MRR             `json:"mrr"`
	FailedPayments        FailedPayments  `json:"failedPayments"`
	AtRiskProjects        []AtRiskProject `json:"atRiskProjects"`
	AtRiskProjectsHasMore bool            `json:"atRiskProjectsHasMore"`
}

// ---- activity ----

// ActivityEntry is one entry of GET /activity: a client, or one project of
// it (ProjectID set), with its last contact.
type ActivityEntry struct {
	ClientID    *string `json:"clientId"`
	ClientName  *string `json:"clientName"`
	ProjectID   *string `json:"projectId"`
	ProjectName *string `json:"projectName"`
	LastContact
}
