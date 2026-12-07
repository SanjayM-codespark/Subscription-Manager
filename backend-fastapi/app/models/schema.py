from typing import Optional
import datetime
import decimal
import uuid

from sqlalchemy import BigInteger, Boolean, CHAR, CheckConstraint, Computed, Date, DateTime, ForeignKeyConstraint, Index, Integer, Numeric, PrimaryKeyConstraint, Text, Time, UniqueConstraint, Uuid, text
from sqlalchemy.dialects.postgresql import ARRAY, CITEXT, JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

class Base(DeclarativeBase):
    pass


class BillingMarkets(Base):
    __tablename__ = 'billing_markets'
    __table_args__ = (
        CheckConstraint("calling_code IS NULL OR calling_code ~ '^\\+[0-9]{1,4}$'::text", name='billing_markets_calling_code_check'),
        CheckConstraint("country_code ~ '^[A-Z]{2}$'::text", name='billing_markets_country_code_check'),
        CheckConstraint("currency_code ~ '^[A-Z]{3}$'::text", name='billing_markets_currency_code_check'),
        CheckConstraint('length(name) >= 1 AND length(name) <= 100', name='billing_markets_name_check'),
        CheckConstraint('tax_label IS NULL OR length(tax_label) <= 40', name='billing_markets_tax_label_check'),
        CheckConstraint('tax_note IS NULL OR length(tax_note) <= 200', name='billing_markets_tax_note_check'),
        CheckConstraint('tax_rate_percent IS NULL OR tax_rate_percent >= 0::numeric AND tax_rate_percent < 100::numeric', name='billing_markets_tax_rate_percent_check'),
        PrimaryKeyConstraint('country_code', name='billing_markets_pkey'),
        UniqueConstraint('country_code', 'currency_code', name='billing_markets_country_code_currency_code_key'),
        Index('uq_market_default', postgresql_where='is_default', unique=True)
    )

    country_code: Mapped[str] = mapped_column(CHAR(2), primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    currency_code: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('100'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    calling_code: Mapped[Optional[str]] = mapped_column(Text)
    tax_label: Mapped[Optional[str]] = mapped_column(Text)
    tax_rate_percent: Mapped[Optional[decimal.Decimal]] = mapped_column(Numeric(5, 2))
    tax_note: Mapped[Optional[str]] = mapped_column(Text)

    plan_prices: Mapped[list['PlanPrices']] = relationship('PlanPrices', back_populates='billing_markets')


class Operators(Base):
    __tablename__ = 'operators'
    __table_args__ = (
        CheckConstraint('email = lower(email)', name='operators_email_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'disabled'::text])", name='operators_status_check'),
        PrimaryKeyConstraint('id', name='operators_pkey'),
        Index('operators_email_key', 'email', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    email: Mapped[str] = mapped_column(Text, nullable=False)
    full_name: Mapped[str] = mapped_column(Text, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    must_change_password: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    failed_logins: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('0'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    locked_until: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    last_login_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    legal_pages: Mapped[list['LegalPages']] = relationship('LegalPages', back_populates='operators')
    operator_sessions: Mapped[list['OperatorSessions']] = relationship('OperatorSessions', back_populates='operator')
    plan_prices: Mapped[list['PlanPrices']] = relationship('PlanPrices', back_populates='operators')
    audit_logs: Mapped[list['AuditLogs']] = relationship('AuditLogs', back_populates='actor_operator')


class PaymentWebhookEvents(Base):
    __tablename__ = 'payment_webhook_events'
    __table_args__ = (
        CheckConstraint("status = ANY (ARRAY['received'::text, 'processed'::text, 'ignored'::text, 'failed'::text])", name='payment_webhook_events_status_check'),
        PrimaryKeyConstraint('id', name='payment_webhook_events_pkey'),
        UniqueConstraint('provider', 'event_id', name='payment_webhook_events_provider_event_id_key'),
        Index('uq_payment_webhook_events_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    provider: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'razorpay'::text"))
    event_id: Mapped[str] = mapped_column(Text, nullable=False)
    event_type: Mapped[str] = mapped_column(Text, nullable=False)
    payload: Mapped[object] = mapped_column(JSONB, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'received'::text"))
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('1'))
    received_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    error: Mapped[Optional[str]] = mapped_column(Text)
    processed_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))


class RecordCounters(Base):
    __tablename__ = 'record_counters'
    __table_args__ = (
        PrimaryKeyConstraint('scope', 'entity', name='record_counters_pkey'),
    )

    scope: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)
    entity: Mapped[str] = mapped_column(Text, primary_key=True)
    last: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SchemaMigrations(Base):
    __tablename__ = 'schema_migrations'
    __table_args__ = (
        PrimaryKeyConstraint('name', name='schema_migrations_pkey'),
    )

    name: Mapped[str] = mapped_column(Text, primary_key=True)
    applied_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))


class SubscriptionPlans(Base):
    __tablename__ = 'subscription_plans'
    __table_args__ = (
        CheckConstraint("audience = ANY (ARRAY['personal'::text, 'business'::text])", name='subscription_plans_audience_check'),
        CheckConstraint("billing_intervals <@ ARRAY['month'::text, 'year'::text] AND cardinality(billing_intervals) > 0", name='subscription_plans_billing_intervals_check'),
        CheckConstraint("code ~ '^[a-z0-9][a-z0-9_-]{1,39}$'::text", name='subscription_plans_code_check'),
        CheckConstraint('length(description) <= 300', name='subscription_plans_description_check'),
        CheckConstraint('length(name) >= 1 AND length(name) <= 60', name='subscription_plans_name_check'),
        PrimaryKeyConstraint('id', name='subscription_plans_pkey'),
        UniqueConstraint('code', name='subscription_plans_code_key'),
        Index('uq_subscription_plans_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    code: Mapped[str] = mapped_column(Text, nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("''::text"))
    audience: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'personal'::text"))
    limits: Mapped[object] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    features: Mapped[object] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    billing_intervals: Mapped[list[str]] = mapped_column(ARRAY(Text()), nullable=False, server_default=text("ARRAY['month'::text, 'year'::text]"))
    is_published: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    is_recommended: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('100'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))

    plan_prices: Mapped[list['PlanPrices']] = relationship('PlanPrices', back_populates='plan')
    subscriptions: Mapped[list['Subscriptions']] = relationship('Subscriptions', back_populates='plan')
    pending_registrations: Mapped[list['PendingRegistrations']] = relationship('PendingRegistrations', back_populates='plan')
    subscription_transactions: Mapped[list['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='plan')
    subscription_events: Mapped[list['SubscriptionEvents']] = relationship('SubscriptionEvents', back_populates='plan')


class Users(Base):
    __tablename__ = 'users'
    __table_args__ = (
        CheckConstraint('length(full_name) >= 1 AND length(full_name) <= 200', name='users_full_name_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'deactivated'::text, 'suspended'::text])", name='users_status_check'),
        PrimaryKeyConstraint('id', name='users_pkey'),
        UniqueConstraint('email', name='users_email_key'),
        Index('uq_users_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    full_name: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    failed_logins: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('0'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    phone: Mapped[Optional[str]] = mapped_column(Text)
    email_verified_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    locked_until: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    last_login_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    devices: Mapped[list['Devices']] = relationship('Devices', back_populates='user')
    email_verification_tokens: Mapped[list['EmailVerificationTokens']] = relationship('EmailVerificationTokens', back_populates='user')
    password_reset_tokens: Mapped[list['PasswordResetTokens']] = relationship('PasswordResetTokens', back_populates='user')
    sessions: Mapped[list['Sessions']] = relationship('Sessions', back_populates='user')
    subscriptions: Mapped['Subscriptions'] = relationship('Subscriptions', uselist=False, back_populates='user')
    system_settings: Mapped[list['SystemSettings']] = relationship('SystemSettings', back_populates='users')
    workspaces: Mapped[list['Workspaces']] = relationship('Workspaces', back_populates='users')
    audit_logs: Mapped[list['AuditLogs']] = relationship('AuditLogs', back_populates='actor_user')
    client_settings: Mapped[list['ClientSettings']] = relationship('ClientSettings', back_populates='users')
    clients: Mapped[list['Clients']] = relationship('Clients', back_populates='users')
    notification_preferences: Mapped[list['NotificationPreferences']] = relationship('NotificationPreferences', back_populates='user')
    pending_registrations: Mapped[list['PendingRegistrations']] = relationship('PendingRegistrations', back_populates='user')
    renewal_activity_logs: Mapped[list['RenewalActivityLogs']] = relationship('RenewalActivityLogs', back_populates='actor_user')
    workspace_invitations: Mapped[list['WorkspaceInvitations']] = relationship('WorkspaceInvitations', back_populates='users')
    workspace_members: Mapped[list['WorkspaceMembers']] = relationship('WorkspaceMembers', back_populates='user')
    client_notification_preferences: Mapped[list['ClientNotificationPreferences']] = relationship('ClientNotificationPreferences', back_populates='users')
    renewals_assigned_user: Mapped[list['Renewals']] = relationship('Renewals', foreign_keys='[Renewals.assigned_user_id]', back_populates='assigned_user')
    renewals_created_by: Mapped[list['Renewals']] = relationship('Renewals', foreign_keys='[Renewals.created_by]', back_populates='users')
    renewals_owner_user: Mapped[list['Renewals']] = relationship('Renewals', foreign_keys='[Renewals.owner_user_id]', back_populates='owner_user')
    subscription_transactions: Mapped[list['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='user')
    client_services_created_by: Mapped[list['ClientServices']] = relationship('ClientServices', foreign_keys='[ClientServices.created_by]', back_populates='users')
    client_services_responsible_user: Mapped[list['ClientServices']] = relationship('ClientServices', foreign_keys='[ClientServices.responsible_user_id]', back_populates='responsible_user')
    subscription_events: Mapped[list['SubscriptionEvents']] = relationship('SubscriptionEvents', back_populates='user')
    payments: Mapped[list['Payments']] = relationship('Payments', back_populates='users')
    service_renewals: Mapped[list['ServiceRenewals']] = relationship('ServiceRenewals', back_populates='users')
    client_notification_logs_recipient_user: Mapped[list['ClientNotificationLogs']] = relationship('ClientNotificationLogs', foreign_keys='[ClientNotificationLogs.recipient_user_id]', back_populates='recipient_user')
    client_notification_logs_triggered_by: Mapped[list['ClientNotificationLogs']] = relationship('ClientNotificationLogs', foreign_keys='[ClientNotificationLogs.triggered_by]', back_populates='users')
    notifications: Mapped[list['Notifications']] = relationship('Notifications', back_populates='user')
    renewal_payments: Mapped[list['RenewalPayments']] = relationship('RenewalPayments', back_populates='users')


class Devices(Base):
    __tablename__ = 'devices'
    __table_args__ = (
        CheckConstraint("platform = ANY (ARRAY['android'::text, 'ios'::text, 'web'::text])", name='devices_platform_check'),
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='devices_user_id_fkey'),
        PrimaryKeyConstraint('id', name='devices_pkey'),
        UniqueConstraint('token', name='devices_token_key'),
        Index('idx_devices_user', 'user_id', postgresql_where='is_active'),
        Index('uq_devices_seq', 'user_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    platform: Mapped[str] = mapped_column(Text, nullable=False)
    token: Mapped[str] = mapped_column(Text, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    last_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)

    user: Mapped['Users'] = relationship('Users', back_populates='devices')


class EmailVerificationTokens(Base):
    __tablename__ = 'email_verification_tokens'
    __table_args__ = (
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='email_verification_tokens_user_id_fkey'),
        PrimaryKeyConstraint('id', name='email_verification_tokens_pkey'),
        UniqueConstraint('token_hash', name='email_verification_tokens_token_hash_key')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    used_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    user: Mapped['Users'] = relationship('Users', back_populates='email_verification_tokens')


class LegalPages(Base):
    __tablename__ = 'legal_pages'
    __table_args__ = (
        CheckConstraint('length(body) <= 50000', name='legal_pages_body_check'),
        CheckConstraint('length(title) >= 1 AND length(title) <= 200', name='legal_pages_title_check'),
        CheckConstraint("slug = ANY (ARRAY['privacy'::text, 'terms'::text])", name='legal_pages_slug_check'),
        ForeignKeyConstraint(['updated_by'], ['operators.id'], ondelete='SET NULL', name='legal_pages_updated_by_fkey'),
        PrimaryKeyConstraint('slug', name='legal_pages_pkey')
    )

    slug: Mapped[str] = mapped_column(Text, primary_key=True)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    operators: Mapped[Optional['Operators']] = relationship('Operators', back_populates='legal_pages')


class OperatorSessions(Base):
    __tablename__ = 'operator_sessions'
    __table_args__ = (
        ForeignKeyConstraint(['operator_id'], ['operators.id'], ondelete='CASCADE', name='operator_sessions_operator_id_fkey'),
        PrimaryKeyConstraint('id', name='operator_sessions_pkey'),
        UniqueConstraint('token_hash', name='operator_sessions_token_hash_key'),
        Index('idx_operator_sessions_operator', 'operator_id')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    operator_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    csrf_token: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    user_agent: Mapped[Optional[str]] = mapped_column(Text)
    ip: Mapped[Optional[str]] = mapped_column(Text)
    revoked_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    operator: Mapped['Operators'] = relationship('Operators', back_populates='operator_sessions')


class PasswordResetTokens(Base):
    __tablename__ = 'password_reset_tokens'
    __table_args__ = (
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='password_reset_tokens_user_id_fkey'),
        PrimaryKeyConstraint('id', name='password_reset_tokens_pkey'),
        UniqueConstraint('token_hash', name='password_reset_tokens_token_hash_key'),
        Index('idx_prt_user', 'user_id')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    used_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    user: Mapped['Users'] = relationship('Users', back_populates='password_reset_tokens')


class PlanPrices(Base):
    __tablename__ = 'plan_prices'
    __table_args__ = (
        CheckConstraint('amount_minor > 0', name='plan_prices_amount_minor_check'),
        CheckConstraint("billing_interval = ANY (ARRAY['month'::text, 'year'::text])", name='plan_prices_billing_interval_check'),
        ForeignKeyConstraint(['country_code', 'currency_code'], ['billing_markets.country_code', 'billing_markets.currency_code'], ondelete='RESTRICT', onupdate='RESTRICT', name='plan_prices_country_code_currency_code_fkey'),
        ForeignKeyConstraint(['plan_id'], ['subscription_plans.id'], ondelete='RESTRICT', name='plan_prices_plan_id_fkey'),
        ForeignKeyConstraint(['updated_by'], ['operators.id'], name='plan_prices_updated_by_fkey'),
        PrimaryKeyConstraint('id', name='plan_prices_pkey'),
        Index('uq_plan_price_active', 'plan_id', 'country_code', 'billing_interval', postgresql_where='is_active', unique=True),
        Index('uq_plan_prices_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    plan_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    country_code: Mapped[str] = mapped_column(CHAR(2), nullable=False)
    currency_code: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    billing_interval: Mapped[str] = mapped_column(Text, nullable=False)
    amount_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tax_inclusive: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    billing_markets: Mapped['BillingMarkets'] = relationship('BillingMarkets', back_populates='plan_prices')
    plan: Mapped['SubscriptionPlans'] = relationship('SubscriptionPlans', back_populates='plan_prices')
    operators: Mapped[Optional['Operators']] = relationship('Operators', back_populates='plan_prices')
    pending_registrations: Mapped[list['PendingRegistrations']] = relationship('PendingRegistrations', back_populates='price')
    subscription_transactions: Mapped[list['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='price')


class Sessions(Base):
    __tablename__ = 'sessions'
    __table_args__ = (
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='sessions_user_id_fkey'),
        PrimaryKeyConstraint('id', name='sessions_pkey'),
        UniqueConstraint('token_hash', name='sessions_token_hash_key'),
        Index('idx_sessions_user', 'user_id'),
        Index('uq_sessions_seq', 'user_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    csrf_token: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    last_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    user_agent: Mapped[Optional[str]] = mapped_column(Text)
    ip: Mapped[Optional[str]] = mapped_column(Text)
    revoked_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    user: Mapped['Users'] = relationship('Users', back_populates='sessions')


class Subscriptions(Base):
    __tablename__ = 'subscriptions'
    __table_args__ = (
        CheckConstraint('amount_minor IS NULL OR amount_minor >= 0', name='subscriptions_amount_minor_check'),
        CheckConstraint("billing_interval = ANY (ARRAY['month'::text, 'year'::text])", name='subscriptions_billing_interval_check'),
        CheckConstraint("billing_model = 'complimentary'::text OR current_period_end IS NOT NULL", name='subscriptions_check'),
        CheckConstraint("billing_model = ANY (ARRAY['fixed_term'::text, 'recurring'::text, 'complimentary'::text])", name='subscriptions_billing_model_check'),
        CheckConstraint("status = ANY (ARRAY['pending'::text, 'trialing'::text, 'active'::text, 'past_due'::text, 'cancelled'::text, 'expired'::text, 'payment_failed'::text])", name='subscriptions_status_check'),
        ForeignKeyConstraint(['plan_id'], ['subscription_plans.id'], name='subscriptions_plan_id_fkey'),
        ForeignKeyConstraint(['user_id'], ['users.id'], name='subscriptions_user_id_fkey'),
        PrimaryKeyConstraint('id', name='subscriptions_pkey'),
        UniqueConstraint('provider_subscription_id', name='subscriptions_provider_subscription_id_key'),
        UniqueConstraint('user_id', name='subscriptions_user_id_key'),
        Index('idx_subscriptions_period_end', 'current_period_end', postgresql_where="(status = ANY (ARRAY['active'::text, 'past_due'::text, 'cancelled'::text]))"),
        Index('uq_subscriptions_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    plan_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False)
    billing_model: Mapped[str] = mapped_column(Text, nullable=False)
    cancel_at_period_end: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    started_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    billing_interval: Mapped[Optional[str]] = mapped_column(Text)
    country_code: Mapped[Optional[str]] = mapped_column(CHAR(2))
    currency_code: Mapped[Optional[str]] = mapped_column(CHAR(3))
    amount_minor: Mapped[Optional[int]] = mapped_column(BigInteger)
    tax_minor: Mapped[Optional[int]] = mapped_column(BigInteger)
    total_minor: Mapped[Optional[int]] = mapped_column(BigInteger)
    current_period_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    current_period_end: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    cancelled_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    provider: Mapped[Optional[str]] = mapped_column(Text)
    provider_subscription_id: Mapped[Optional[str]] = mapped_column(Text)

    plan: Mapped['SubscriptionPlans'] = relationship('SubscriptionPlans', back_populates='subscriptions')
    user: Mapped['Users'] = relationship('Users', back_populates='subscriptions')
    subscription_transactions: Mapped[list['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='subscription')
    subscription_events: Mapped[list['SubscriptionEvents']] = relationship('SubscriptionEvents', back_populates='subscription')


class SystemSettings(Base):
    __tablename__ = 'system_settings'
    __table_args__ = (
        ForeignKeyConstraint(['updated_by'], ['users.id'], name='system_settings_updated_by_fkey'),
        PrimaryKeyConstraint('key', name='system_settings_pkey')
    )

    key: Mapped[str] = mapped_column(Text, primary_key=True)
    value: Mapped[object] = mapped_column(JSONB, nullable=False)
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    users: Mapped[Optional['Users']] = relationship('Users', back_populates='system_settings')


class Workspaces(Base):
    __tablename__ = 'workspaces'
    __table_args__ = (
        CheckConstraint("default_currency ~ '^[A-Z]{3}$'::text", name='workspaces_default_currency_check'),
        CheckConstraint('length(name) >= 1 AND length(name) <= 200', name='workspaces_name_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'suspended'::text, 'archived'::text])", name='workspaces_status_check'),
        CheckConstraint("type = ANY (ARRAY['personal'::text, 'company'::text])", name='workspaces_type_check'),
        ForeignKeyConstraint(['created_by'], ['users.id'], name='workspaces_created_by_fkey'),
        PrimaryKeyConstraint('id', name='workspaces_pkey'),
        Index('uq_workspaces_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    name: Mapped[str] = mapped_column(Text, nullable=False)
    type: Mapped[str] = mapped_column(Text, nullable=False)
    timezone: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'UTC'::text"))
    default_currency: Mapped[str] = mapped_column(CHAR(3), nullable=False, server_default=text("'USD'::bpchar"))
    profile: Mapped[object] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    notification_channels: Mapped[object] = mapped_column(JSONB, nullable=False, server_default=text('\'{"push": true, "email": true}\'::jsonb'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    reminder_time: Mapped[datetime.time] = mapped_column(Time, nullable=False, server_default=text("'09:00:00'::time without time zone"))

    users: Mapped['Users'] = relationship('Users', back_populates='workspaces')
    audit_logs: Mapped[list['AuditLogs']] = relationship('AuditLogs', back_populates='workspace')
    categories: Mapped[list['Categories']] = relationship('Categories', back_populates='workspace')
    client_settings: Mapped['ClientSettings'] = relationship('ClientSettings', uselist=False, back_populates='workspace')
    clients: Mapped[list['Clients']] = relationship('Clients', back_populates='workspace')
    notification_preferences: Mapped[list['NotificationPreferences']] = relationship('NotificationPreferences', back_populates='workspace')
    reminder_rules: Mapped[list['ReminderRules']] = relationship('ReminderRules', back_populates='workspace')
    renewal_activity_logs: Mapped[list['RenewalActivityLogs']] = relationship('RenewalActivityLogs', back_populates='workspace')
    service_categories: Mapped[list['ServiceCategories']] = relationship('ServiceCategories', back_populates='workspace')
    workspace_invitations: Mapped[list['WorkspaceInvitations']] = relationship('WorkspaceInvitations', back_populates='workspace')
    workspace_members: Mapped[list['WorkspaceMembers']] = relationship('WorkspaceMembers', back_populates='workspace')
    renewals: Mapped[list['Renewals']] = relationship('Renewals', back_populates='workspace')
    client_notification_logs: Mapped[list['ClientNotificationLogs']] = relationship('ClientNotificationLogs', back_populates='workspace')
    notifications: Mapped[list['Notifications']] = relationship('Notifications', back_populates='workspace')


class AuditLogs(Base):
    __tablename__ = 'audit_logs'
    __table_args__ = (
        ForeignKeyConstraint(['actor_operator_id'], ['operators.id'], ondelete='SET NULL', name='audit_logs_actor_operator_id_fkey'),
        ForeignKeyConstraint(['actor_user_id'], ['users.id'], ondelete='SET NULL', name='audit_logs_actor_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='SET NULL', name='audit_logs_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='audit_logs_pkey'),
        Index('idx_audit_action', 'action', 'created_at'),
        Index('idx_audit_ws', 'workspace_id', 'created_at')
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    action: Mapped[str] = mapped_column(Text, nullable=False)
    metadata_: Mapped[object] = mapped_column('metadata', JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    workspace_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    actor_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    entity_type: Mapped[Optional[str]] = mapped_column(Text)
    entity_id: Mapped[Optional[str]] = mapped_column(Text)
    ip: Mapped[Optional[str]] = mapped_column(Text)
    actor_operator_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    actor_operator: Mapped[Optional['Operators']] = relationship('Operators', back_populates='audit_logs')
    actor_user: Mapped[Optional['Users']] = relationship('Users', back_populates='audit_logs')
    workspace: Mapped[Optional['Workspaces']] = relationship('Workspaces', back_populates='audit_logs')


class Categories(Base):
    __tablename__ = 'categories'
    __table_args__ = (
        CheckConstraint('length(name) >= 1 AND length(name) <= 100', name='categories_name_check'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='categories_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='categories_pkey'),
        Index('uq_cat_system_name', postgresql_where='(workspace_id IS NULL)', unique=True),
        Index('uq_cat_ws_name', 'workspace_id', postgresql_where='(workspace_id IS NOT NULL)', unique=True),
        Index('uq_categories_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    name: Mapped[str] = mapped_column(Text, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    workspace_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    color: Mapped[Optional[str]] = mapped_column(Text)

    workspace: Mapped[Optional['Workspaces']] = relationship('Workspaces', back_populates='categories')
    renewals: Mapped[list['Renewals']] = relationship('Renewals', back_populates='category')


class ClientSettings(Base):
    __tablename__ = 'client_settings'
    __table_args__ = (
        CheckConstraint('expiring_soon_days >= 1 AND expiring_soon_days <= 365', name='client_settings_expiring_soon_days_check'),
        ForeignKeyConstraint(['updated_by'], ['users.id'], name='client_settings_updated_by_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='client_settings_workspace_id_fkey'),
        PrimaryKeyConstraint('workspace_id', name='client_settings_pkey')
    )

    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)
    client_reminder_days: Mapped[list[int]] = mapped_column(ARRAY(Integer()), nullable=False, server_default=text("'{30,15,7,3,1,0,-1}'::integer[]"))
    internal_reminder_days: Mapped[list[int]] = mapped_column(ARRAY(Integer()), nullable=False, server_default=text("'{30,15,7,3,1,0,-1}'::integer[]"))
    internal_emails: Mapped[list[str]] = mapped_column(ARRAY(Text()), nullable=False, server_default=text("'{}'::text[]"))
    notify_clients: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    notify_internal: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    expiring_soon_days: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('30'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    sender_name: Mapped[Optional[str]] = mapped_column(Text)
    email_signature: Mapped[Optional[str]] = mapped_column(Text)
    updated_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    users: Mapped[Optional['Users']] = relationship('Users', back_populates='client_settings')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='client_settings')


class Clients(Base):
    __tablename__ = 'clients'
    __table_args__ = (
        CheckConstraint('length(company_name) >= 1 AND length(company_name) <= 200', name='clients_company_name_check'),
        CheckConstraint('length(contact_person) >= 1 AND length(contact_person) <= 200', name='clients_contact_person_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'inactive'::text])", name='clients_status_check'),
        ForeignKeyConstraint(['created_by'], ['users.id'], name='clients_created_by_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='clients_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='clients_pkey'),
        UniqueConstraint('id', 'workspace_id', name='clients_id_workspace_id_key'),
        Index('idx_clients_ws_status', 'workspace_id', 'status'),
        Index('uq_clients_seq', 'workspace_id', 'seq_no', unique=True),
        Index('uq_clients_ws_name', 'workspace_id', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    company_name: Mapped[str] = mapped_column(Text, nullable=False)
    contact_person: Mapped[str] = mapped_column(Text, nullable=False)
    primary_email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    phone: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    logo_url: Mapped[Optional[str]] = mapped_column(Text)
    secondary_email: Mapped[Optional[str]] = mapped_column(CITEXT)
    alt_phone: Mapped[Optional[str]] = mapped_column(Text)
    address: Mapped[Optional[str]] = mapped_column(Text)
    city: Mapped[Optional[str]] = mapped_column(Text)
    state: Mapped[Optional[str]] = mapped_column(Text)
    country: Mapped[Optional[str]] = mapped_column(Text)
    gst_number: Mapped[Optional[str]] = mapped_column(Text)
    website_url: Mapped[Optional[str]] = mapped_column(Text)
    notes: Mapped[Optional[str]] = mapped_column(Text)
    assigned_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    users: Mapped['Users'] = relationship('Users', back_populates='clients')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='clients')
    client_contacts: Mapped[list['ClientContacts']] = relationship('ClientContacts', back_populates='clients')
    client_notification_preferences: Mapped[list['ClientNotificationPreferences']] = relationship('ClientNotificationPreferences', back_populates='clients')
    client_services: Mapped[list['ClientServices']] = relationship('ClientServices', back_populates='clients')
    client_notification_logs: Mapped[list['ClientNotificationLogs']] = relationship('ClientNotificationLogs', back_populates='clients')


class NotificationPreferences(Base):
    __tablename__ = 'notification_preferences'
    __table_args__ = (
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='notification_preferences_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='notification_preferences_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='notification_preferences_pkey'),
        UniqueConstraint('user_id', 'workspace_id', name='notification_preferences_user_id_workspace_id_key')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    email_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    push_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))

    user: Mapped['Users'] = relationship('Users', back_populates='notification_preferences')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='notification_preferences')


class PendingRegistrations(Base):
    __tablename__ = 'pending_registrations'
    __table_args__ = (
        CheckConstraint('amount_minor > 0', name='pending_registrations_amount_minor_check'),
        CheckConstraint("billing_interval = ANY (ARRAY['month'::text, 'year'::text])", name='pending_registrations_billing_interval_check'),
        CheckConstraint("status = ANY (ARRAY['pending_payment'::text, 'payment_failed'::text, 'activated'::text, 'cancelled'::text, 'expired'::text])", name='pending_registrations_status_check'),
        CheckConstraint('tax_minor >= 0', name='pending_registrations_tax_minor_check'),
        CheckConstraint('total_minor > 0', name='pending_registrations_total_minor_check'),
        ForeignKeyConstraint(['plan_id'], ['subscription_plans.id'], name='pending_registrations_plan_id_fkey'),
        ForeignKeyConstraint(['price_id'], ['plan_prices.id'], name='pending_registrations_price_id_fkey'),
        ForeignKeyConstraint(['user_id'], ['users.id'], name='pending_registrations_user_id_fkey'),
        PrimaryKeyConstraint('id', name='pending_registrations_pkey'),
        Index('uq_pending_registration_open', 'email', postgresql_where="(status = ANY (ARRAY['pending_payment'::text, 'payment_failed'::text]))", unique=True),
        Index('uq_pending_registrations_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    full_name: Mapped[str] = mapped_column(Text, nullable=False)
    phone: Mapped[str] = mapped_column(Text, nullable=False)
    resume_token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'pending_payment'::text"))
    plan_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    price_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    country_code: Mapped[str] = mapped_column(CHAR(2), nullable=False)
    currency_code: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    billing_interval: Mapped[str] = mapped_column(Text, nullable=False)
    amount_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tax_minor: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text('0'))
    total_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tax_inclusive: Mapped[bool] = mapped_column(Boolean, nullable=False)
    timezone: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'UTC'::text"))
    consent_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    password_hash: Mapped[Optional[str]] = mapped_column(Text)
    requested_country: Mapped[Optional[str]] = mapped_column(CHAR(2))
    user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    activated_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    plan: Mapped['SubscriptionPlans'] = relationship('SubscriptionPlans', back_populates='pending_registrations')
    price: Mapped['PlanPrices'] = relationship('PlanPrices', back_populates='pending_registrations')
    user: Mapped[Optional['Users']] = relationship('Users', back_populates='pending_registrations')
    subscription_transactions: Mapped[list['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='registration')


class ReminderRules(Base):
    __tablename__ = 'reminder_rules'
    __table_args__ = (
        CheckConstraint('days_before >= 0 AND days_before <= 365', name='reminder_rules_days_before_check'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='reminder_rules_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='reminder_rules_pkey'),
        Index('uq_rr_sys_days', 'days_before', postgresql_where='(workspace_id IS NULL)', unique=True),
        Index('uq_rr_ws_days', 'workspace_id', 'days_before', postgresql_where='(workspace_id IS NOT NULL)', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    days_before: Mapped[int] = mapped_column(Integer, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    workspace_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    workspace: Mapped[Optional['Workspaces']] = relationship('Workspaces', back_populates='reminder_rules')


class RenewalActivityLogs(Base):
    __tablename__ = 'renewal_activity_logs'
    __table_args__ = (
        ForeignKeyConstraint(['actor_user_id'], ['users.id'], ondelete='SET NULL', name='renewal_activity_logs_actor_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='renewal_activity_logs_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='renewal_activity_logs_pkey'),
        Index('idx_activity_client', 'client_id', 'created_at'),
        Index('idx_activity_service', 'service_id', 'created_at'),
        Index('idx_activity_ws', 'workspace_id', 'created_at')
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    action: Mapped[str] = mapped_column(Text, nullable=False)
    details: Mapped[object] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    client_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    service_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    service_renewal_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    actor_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    actor_user: Mapped[Optional['Users']] = relationship('Users', back_populates='renewal_activity_logs')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='renewal_activity_logs')


class ServiceCategories(Base):
    __tablename__ = 'service_categories'
    __table_args__ = (
        CheckConstraint('length(name) >= 1 AND length(name) <= 100', name='service_categories_name_check'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='service_categories_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='service_categories_pkey'),
        Index('uq_service_categories_seq', 'workspace_id', 'seq_no', unique=True),
        Index('uq_svc_cat_system_name', postgresql_where='(workspace_id IS NULL)', unique=True),
        Index('uq_svc_cat_ws_name', 'workspace_id', postgresql_where='(workspace_id IS NOT NULL)', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    name: Mapped[str] = mapped_column(Text, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    workspace_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    workspace: Mapped[Optional['Workspaces']] = relationship('Workspaces', back_populates='service_categories')
    client_services: Mapped[list['ClientServices']] = relationship('ClientServices', back_populates='category')


class WorkspaceInvitations(Base):
    __tablename__ = 'workspace_invitations'
    __table_args__ = (
        CheckConstraint("role = ANY (ARRAY['admin'::text, 'manager'::text, 'member'::text, 'staff'::text, 'accounts'::text, 'technician'::text, 'viewer'::text])", name='workspace_invitations_role_check'),
        ForeignKeyConstraint(['invited_by'], ['users.id'], name='workspace_invitations_invited_by_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='workspace_invitations_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='workspace_invitations_pkey'),
        UniqueConstraint('token_hash', name='workspace_invitations_token_hash_key'),
        Index('uq_invite_pending', 'workspace_id', 'email', postgresql_where='((accepted_at IS NULL) AND (revoked_at IS NULL))', unique=True),
        Index('uq_workspace_invitations_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    role: Mapped[str] = mapped_column(Text, nullable=False)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False)
    invited_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    accepted_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    revoked_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    users: Mapped['Users'] = relationship('Users', back_populates='workspace_invitations')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='workspace_invitations')


class WorkspaceMembers(Base):
    __tablename__ = 'workspace_members'
    __table_args__ = (
        CheckConstraint("role = ANY (ARRAY['owner'::text, 'admin'::text, 'manager'::text, 'member'::text, 'staff'::text, 'accounts'::text, 'technician'::text, 'viewer'::text])", name='workspace_members_role_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'removed'::text])", name='workspace_members_status_check'),
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='workspace_members_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='workspace_members_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='workspace_members_pkey'),
        UniqueConstraint('workspace_id', 'user_id', name='workspace_members_workspace_id_user_id_key'),
        Index('idx_wm_user', 'user_id', postgresql_where="(status = 'active'::text)"),
        Index('uq_wm_one_owner', 'workspace_id', postgresql_where="((role = 'owner'::text) AND (status = 'active'::text))", unique=True),
        Index('uq_workspace_members_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    role: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)

    user: Mapped['Users'] = relationship('Users', back_populates='workspace_members')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='workspace_members')


class ClientContacts(Base):
    __tablename__ = 'client_contacts'
    __table_args__ = (
        CheckConstraint('length(name) >= 1 AND length(name) <= 200', name='client_contacts_name_check'),
        ForeignKeyConstraint(['client_id', 'workspace_id'], ['clients.id', 'clients.workspace_id'], ondelete='CASCADE', name='client_contacts_client_id_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='client_contacts_pkey'),
        UniqueConstraint('client_id', 'email', name='client_contacts_client_id_email_key'),
        UniqueConstraint('id', 'client_id', 'workspace_id', name='client_contacts_id_client_id_workspace_id_key')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    receives_renewal_emails: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    phone: Mapped[Optional[str]] = mapped_column(Text)
    job_title: Mapped[Optional[str]] = mapped_column(Text)

    clients: Mapped['Clients'] = relationship('Clients', back_populates='client_contacts')
    client_services: Mapped[list['ClientServices']] = relationship('ClientServices', back_populates='client_contacts')


class ClientNotificationPreferences(Base):
    __tablename__ = 'client_notification_preferences'
    __table_args__ = (
        ForeignKeyConstraint(['client_id', 'workspace_id'], ['clients.id', 'clients.workspace_id'], ondelete='CASCADE', name='client_notification_preferences_client_id_workspace_id_fkey'),
        ForeignKeyConstraint(['updated_by'], ['users.id'], name='client_notification_preferences_updated_by_fkey'),
        PrimaryKeyConstraint('client_id', name='client_notification_preferences_pkey')
    )

    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    email_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('true'))
    push_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    consent_note: Mapped[Optional[str]] = mapped_column(Text)
    updated_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    clients: Mapped['Clients'] = relationship('Clients', back_populates='client_notification_preferences')
    users: Mapped[Optional['Users']] = relationship('Users', back_populates='client_notification_preferences')


class Renewals(Base):
    __tablename__ = 'renewals'
    __table_args__ = (
        CheckConstraint("(frequency = 'custom'::text) = (custom_interval_months IS NOT NULL)", name='renewals_check1'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='renewals_currency_check'),
        CheckConstraint('custom_interval_months >= 1 AND custom_interval_months <= 600', name='renewals_custom_interval_months_check'),
        CheckConstraint('expected_cost >= 0::numeric', name='renewals_expected_cost_check'),
        CheckConstraint('expiry_date >= start_date', name='renewals_check'),
        CheckConstraint("frequency = ANY (ARRAY['one_time'::text, 'monthly'::text, 'quarterly'::text, 'semi_annual'::text, 'yearly'::text, 'custom'::text])", name='renewals_frequency_check'),
        CheckConstraint('length(name) >= 1 AND length(name) <= 250', name='renewals_name_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'cancelled'::text, 'archived'::text])", name='renewals_status_check'),
        ForeignKeyConstraint(['assigned_user_id'], ['users.id'], ondelete='SET NULL', name='renewals_assigned_user_id_fkey'),
        ForeignKeyConstraint(['category_id'], ['categories.id'], name='renewals_category_id_fkey'),
        ForeignKeyConstraint(['created_by'], ['users.id'], name='renewals_created_by_fkey'),
        ForeignKeyConstraint(['owner_user_id'], ['users.id'], ondelete='SET NULL', name='renewals_owner_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='renewals_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='renewals_pkey'),
        UniqueConstraint('id', 'workspace_id', name='renewals_id_workspace_id_key'),
        Index('idx_renewals_assigned', 'assigned_user_id'),
        Index('idx_renewals_ws_expiry', 'workspace_id', 'expiry_date', postgresql_where="(status = 'active'::text)"),
        Index('idx_renewals_ws_status', 'workspace_id', 'status'),
        Index('uq_renewals_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    start_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    expiry_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    frequency: Mapped[str] = mapped_column(Text, nullable=False)
    expected_cost: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False, server_default=text('0'))
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    auto_renew: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    category_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    vendor: Mapped[Optional[str]] = mapped_column(Text)
    description: Mapped[Optional[str]] = mapped_column(Text)
    reference_number: Mapped[Optional[str]] = mapped_column(Text)
    custom_interval_months: Mapped[Optional[int]] = mapped_column(Integer)
    assigned_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    owner_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    contact_name: Mapped[Optional[str]] = mapped_column(Text)
    contact_email: Mapped[Optional[str]] = mapped_column(Text)
    contact_phone: Mapped[Optional[str]] = mapped_column(Text)
    notes: Mapped[Optional[str]] = mapped_column(Text)

    assigned_user: Mapped[Optional['Users']] = relationship('Users', foreign_keys=[assigned_user_id], back_populates='renewals_assigned_user')
    category: Mapped[Optional['Categories']] = relationship('Categories', back_populates='renewals')
    users: Mapped['Users'] = relationship('Users', foreign_keys=[created_by], back_populates='renewals_created_by')
    owner_user: Mapped[Optional['Users']] = relationship('Users', foreign_keys=[owner_user_id], back_populates='renewals_owner_user')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='renewals')
    renewal_periods: Mapped[list['RenewalPeriods']] = relationship('RenewalPeriods', back_populates='renewals')
    payments: Mapped[list['Payments']] = relationship('Payments', back_populates='renewals')
    notifications: Mapped[list['Notifications']] = relationship('Notifications', back_populates='renewals')


class SubscriptionTransactions(Base):
    __tablename__ = 'subscription_transactions'
    __table_args__ = (
        CheckConstraint('amount_minor > 0', name='subscription_transactions_amount_minor_check'),
        CheckConstraint("billing_interval = ANY (ARRAY['month'::text, 'year'::text])", name='subscription_transactions_billing_interval_check'),
        CheckConstraint("billing_model = ANY (ARRAY['fixed_term'::text, 'recurring'::text])", name='subscription_transactions_billing_model_check'),
        CheckConstraint('refunded_minor <= total_minor', name='subscription_transactions_check1'),
        CheckConstraint('refunded_minor >= 0', name='subscription_transactions_refunded_minor_check'),
        CheckConstraint("status = ANY (ARRAY['created'::text, 'pending'::text, 'authorized'::text, 'paid'::text, 'failed'::text, 'cancelled'::text, 'refunded'::text, 'partially_refunded'::text])", name='subscription_transactions_status_check'),
        CheckConstraint('tax_minor >= 0', name='subscription_transactions_tax_minor_check'),
        CheckConstraint('total_minor = (amount_minor +\nCASE\n    WHEN tax_inclusive THEN 0::bigint\n    ELSE tax_minor\nEND)', name='subscription_transactions_check'),
        CheckConstraint('total_minor > 0', name='subscription_transactions_total_minor_check'),
        CheckConstraint("type = ANY (ARRAY['initial'::text, 'renewal'::text, 'plan_change'::text])", name='subscription_transactions_type_check'),
        ForeignKeyConstraint(['plan_id'], ['subscription_plans.id'], name='subscription_transactions_plan_id_fkey'),
        ForeignKeyConstraint(['price_id'], ['plan_prices.id'], name='subscription_transactions_price_id_fkey'),
        ForeignKeyConstraint(['registration_id'], ['pending_registrations.id'], name='subscription_transactions_registration_id_fkey'),
        ForeignKeyConstraint(['subscription_id'], ['subscriptions.id'], name='subscription_transactions_subscription_id_fkey'),
        ForeignKeyConstraint(['user_id'], ['users.id'], name='subscription_transactions_user_id_fkey'),
        PrimaryKeyConstraint('id', name='subscription_transactions_pkey'),
        UniqueConstraint('provider_order_id', name='subscription_transactions_provider_order_id_key'),
        UniqueConstraint('provider_payment_id', name='subscription_transactions_provider_payment_id_key'),
        Index('idx_sub_tx_registration', 'registration_id'),
        Index('idx_sub_tx_status', 'status', 'created_at'),
        Index('idx_sub_tx_user', 'user_id', 'created_at'),
        Index('uq_subscription_transactions_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    type: Mapped[str] = mapped_column(Text, nullable=False)
    customer_email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    customer_name: Mapped[str] = mapped_column(Text, nullable=False)
    plan_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    plan_snapshot: Mapped[object] = mapped_column(JSONB, nullable=False)
    country_code: Mapped[str] = mapped_column(CHAR(2), nullable=False)
    currency_code: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    billing_interval: Mapped[str] = mapped_column(Text, nullable=False)
    billing_model: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'fixed_term'::text"))
    amount_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tax_minor: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text('0'))
    total_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tax_inclusive: Mapped[bool] = mapped_column(Boolean, nullable=False)
    provider: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'razorpay'::text"))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'created'::text"))
    refunded_minor: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text('0'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    registration_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    subscription_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    price_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    provider_order_id: Mapped[Optional[str]] = mapped_column(Text)
    provider_payment_id: Mapped[Optional[str]] = mapped_column(Text)
    provider_subscription_id: Mapped[Optional[str]] = mapped_column(Text)
    failure_code: Mapped[Optional[str]] = mapped_column(Text)
    failure_reason: Mapped[Optional[str]] = mapped_column(Text)
    payment_method: Mapped[Optional[object]] = mapped_column(JSONB)
    period_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    period_end: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    receipt_sent_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    failure_notice_sent_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    paid_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    plan: Mapped['SubscriptionPlans'] = relationship('SubscriptionPlans', back_populates='subscription_transactions')
    price: Mapped[Optional['PlanPrices']] = relationship('PlanPrices', back_populates='subscription_transactions')
    registration: Mapped[Optional['PendingRegistrations']] = relationship('PendingRegistrations', back_populates='subscription_transactions')
    subscription: Mapped[Optional['Subscriptions']] = relationship('Subscriptions', back_populates='subscription_transactions')
    user: Mapped[Optional['Users']] = relationship('Users', back_populates='subscription_transactions')
    subscription_events: Mapped[list['SubscriptionEvents']] = relationship('SubscriptionEvents', back_populates='transaction')
    subscription_refunds: Mapped[list['SubscriptionRefunds']] = relationship('SubscriptionRefunds', back_populates='transaction')


class ClientServices(Base):
    __tablename__ = 'client_services'
    __table_args__ = (
        CheckConstraint("(renewal_period = 'custom'::text) = (custom_interval_months IS NOT NULL)", name='client_services_check1'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='client_services_currency_check'),
        CheckConstraint('current_expiry_date >= start_date', name='client_services_check'),
        CheckConstraint('custom_interval_months >= 1 AND custom_interval_months <= 600', name='client_services_custom_interval_months_check'),
        CheckConstraint('length(name) >= 1 AND length(name) <= 250', name='client_services_name_check'),
        CheckConstraint('renewal_amount >= 0::numeric', name='client_services_renewal_amount_check'),
        CheckConstraint("renewal_period = ANY (ARRAY['monthly'::text, 'quarterly'::text, 'half_yearly'::text, 'yearly'::text, 'custom'::text])", name='client_services_renewal_period_check'),
        CheckConstraint("status = ANY (ARRAY['active'::text, 'renewal_pending'::text, 'cancelled'::text])", name='client_services_status_check'),
        CheckConstraint('tax_amount >= 0::numeric', name='client_services_tax_amount_check'),
        ForeignKeyConstraint(['category_id'], ['service_categories.id'], name='client_services_category_id_fkey'),
        ForeignKeyConstraint(['client_contact_id', 'client_id', 'workspace_id'], ['client_contacts.id', 'client_contacts.client_id', 'client_contacts.workspace_id'], name='client_services_client_contact_id_client_id_workspace_id_fkey'),
        ForeignKeyConstraint(['client_id', 'workspace_id'], ['clients.id', 'clients.workspace_id'], ondelete='CASCADE', name='client_services_client_id_workspace_id_fkey'),
        ForeignKeyConstraint(['created_by'], ['users.id'], name='client_services_created_by_fkey'),
        ForeignKeyConstraint(['responsible_user_id'], ['users.id'], ondelete='SET NULL', name='client_services_responsible_user_id_fkey'),
        PrimaryKeyConstraint('id', name='client_services_pkey'),
        UniqueConstraint('id', 'client_id', 'workspace_id', name='client_services_id_client_id_workspace_id_key'),
        UniqueConstraint('id', 'workspace_id', name='client_services_id_workspace_id_key'),
        Index('idx_client_services_client', 'client_id'),
        Index('idx_client_services_resp', 'responsible_user_id'),
        Index('idx_client_services_ws_expiry', 'workspace_id', 'current_expiry_date', postgresql_where="(status <> 'cancelled'::text)"),
        Index('uq_client_service_dup', 'client_id', postgresql_where="(status <> 'cancelled'::text)", unique=True),
        Index('uq_client_services_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    start_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    current_expiry_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    renewal_period: Mapped[str] = mapped_column(Text, nullable=False)
    renewal_amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    tax_amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False, server_default=text('0'))
    client_notification_emails: Mapped[list[str]] = mapped_column(ARRAY(Text()), nullable=False, server_default=text("'{}'::text[]"))
    internal_notification_emails: Mapped[list[str]] = mapped_column(ARRAY(Text()), nullable=False, server_default=text("'{}'::text[]"))
    auto_renewal: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text('false'))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'active'::text"))
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    category_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    description: Mapped[Optional[str]] = mapped_column(Text)
    provider: Mapped[Optional[str]] = mapped_column(Text)
    domain_name: Mapped[Optional[str]] = mapped_column(Text)
    reference_enc: Mapped[Optional[str]] = mapped_column(Text)
    purchase_date: Mapped[Optional[datetime.date]] = mapped_column(Date)
    custom_interval_months: Mapped[Optional[int]] = mapped_column(Integer)
    total_amount: Mapped[Optional[decimal.Decimal]] = mapped_column(Numeric(14, 2), Computed('(renewal_amount + tax_amount)', persisted=True))
    responsible_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    client_contact_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    notes: Mapped[Optional[str]] = mapped_column(Text)

    category: Mapped[Optional['ServiceCategories']] = relationship('ServiceCategories', back_populates='client_services')
    client_contacts: Mapped[Optional['ClientContacts']] = relationship('ClientContacts', back_populates='client_services')
    clients: Mapped['Clients'] = relationship('Clients', back_populates='client_services')
    users: Mapped['Users'] = relationship('Users', foreign_keys=[created_by], back_populates='client_services_created_by')
    responsible_user: Mapped[Optional['Users']] = relationship('Users', foreign_keys=[responsible_user_id], back_populates='client_services_responsible_user')
    service_renewals: Mapped[list['ServiceRenewals']] = relationship('ServiceRenewals', back_populates='client_services')


class RenewalPeriods(Base):
    __tablename__ = 'renewal_periods'
    __table_args__ = (
        CheckConstraint("(status = 'completed'::text) = (completed_at IS NOT NULL)", name='renewal_periods_check1'),
        CheckConstraint('cost >= 0::numeric', name='renewal_periods_cost_check'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='renewal_periods_currency_check'),
        CheckConstraint('period_end >= period_start', name='renewal_periods_check'),
        CheckConstraint("status = ANY (ARRAY['current'::text, 'completed'::text, 'lapsed'::text, 'cancelled'::text])", name='renewal_periods_status_check'),
        ForeignKeyConstraint(['renewal_id', 'workspace_id'], ['renewals.id', 'renewals.workspace_id'], ondelete='CASCADE', name='renewal_periods_renewal_id_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='renewal_periods_pkey'),
        UniqueConstraint('id', 'workspace_id', name='renewal_periods_id_workspace_id_key'),
        Index('idx_periods_ws', 'workspace_id', 'period_end'),
        Index('uq_period_one_current', 'renewal_id', postgresql_where="(status = 'current'::text)", unique=True),
        Index('uq_period_range', 'renewal_id', 'period_start', 'period_end', unique=True),
        Index('uq_renewal_periods_seq', 'renewal_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    renewal_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    period_start: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    period_end: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    cost: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False, server_default=text('0'))
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'current'::text"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    completed_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    renewals: Mapped['Renewals'] = relationship('Renewals', back_populates='renewal_periods')
    payments: Mapped[list['Payments']] = relationship('Payments', back_populates='renewal_periods')


class SubscriptionEvents(Base):
    __tablename__ = 'subscription_events'
    __table_args__ = (
        ForeignKeyConstraint(['plan_id'], ['subscription_plans.id'], name='subscription_events_plan_id_fkey'),
        ForeignKeyConstraint(['subscription_id'], ['subscriptions.id'], name='subscription_events_subscription_id_fkey'),
        ForeignKeyConstraint(['transaction_id'], ['subscription_transactions.id'], name='subscription_events_transaction_id_fkey'),
        ForeignKeyConstraint(['user_id'], ['users.id'], name='subscription_events_user_id_fkey'),
        PrimaryKeyConstraint('id', name='subscription_events_pkey'),
        UniqueConstraint('dedupe_key', name='subscription_events_dedupe_key_key'),
        Index('idx_sub_events_user', 'user_id', 'created_at')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    type: Mapped[str] = mapped_column(Text, nullable=False)
    metadata_: Mapped[object] = mapped_column('metadata', JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    subscription_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    from_status: Mapped[Optional[str]] = mapped_column(Text)
    to_status: Mapped[Optional[str]] = mapped_column(Text)
    plan_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    transaction_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    period_start: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    period_end: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    dedupe_key: Mapped[Optional[str]] = mapped_column(Text)

    plan: Mapped[Optional['SubscriptionPlans']] = relationship('SubscriptionPlans', back_populates='subscription_events')
    subscription: Mapped[Optional['Subscriptions']] = relationship('Subscriptions', back_populates='subscription_events')
    transaction: Mapped[Optional['SubscriptionTransactions']] = relationship('SubscriptionTransactions', back_populates='subscription_events')
    user: Mapped['Users'] = relationship('Users', back_populates='subscription_events')


class SubscriptionRefunds(Base):
    __tablename__ = 'subscription_refunds'
    __table_args__ = (
        CheckConstraint('amount_minor > 0', name='subscription_refunds_amount_minor_check'),
        ForeignKeyConstraint(['transaction_id'], ['subscription_transactions.id'], name='subscription_refunds_transaction_id_fkey'),
        PrimaryKeyConstraint('id', name='subscription_refunds_pkey'),
        UniqueConstraint('provider_refund_id', name='subscription_refunds_provider_refund_id_key'),
        Index('idx_sub_refund_tx', 'transaction_id')
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    transaction_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    provider_refund_id: Mapped[str] = mapped_column(Text, nullable=False)
    amount_minor: Mapped[int] = mapped_column(BigInteger, nullable=False)
    currency_code: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    reason: Mapped[Optional[str]] = mapped_column(Text)

    transaction: Mapped['SubscriptionTransactions'] = relationship('SubscriptionTransactions', back_populates='subscription_refunds')


class Payments(Base):
    __tablename__ = 'payments'
    __table_args__ = (
        CheckConstraint('amount >= 0::numeric', name='payments_amount_check'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='payments_currency_check'),
        CheckConstraint("method = ANY (ARRAY['bank_transfer'::text, 'card'::text, 'cash'::text, 'upi'::text, 'other'::text])", name='payments_method_check'),
        CheckConstraint("status = ANY (ARRAY['confirmed'::text, 'voided'::text])", name='payments_status_check'),
        ForeignKeyConstraint(['corrects_payment_id'], ['payments.id'], name='payments_corrects_payment_id_fkey'),
        ForeignKeyConstraint(['recorded_by'], ['users.id'], name='payments_recorded_by_fkey'),
        ForeignKeyConstraint(['renewal_id', 'workspace_id'], ['renewals.id', 'renewals.workspace_id'], name='payments_renewal_id_workspace_id_fkey'),
        ForeignKeyConstraint(['renewal_period_id', 'workspace_id'], ['renewal_periods.id', 'renewal_periods.workspace_id'], name='payments_renewal_period_id_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='payments_pkey'),
        Index('idx_payments_period', 'renewal_period_id'),
        Index('idx_payments_ws_date', 'workspace_id', 'payment_date'),
        Index('uq_payments_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    renewal_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    renewal_period_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    payment_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    method: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'confirmed'::text"))
    recorded_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    transaction_ref: Mapped[Optional[str]] = mapped_column(Text)
    receipt_path: Mapped[Optional[str]] = mapped_column(Text)
    notes: Mapped[Optional[str]] = mapped_column(Text)
    corrects_payment_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    corrects_payment: Mapped[Optional['Payments']] = relationship('Payments', remote_side=[id], back_populates='corrects_payment_reverse')
    corrects_payment_reverse: Mapped[list['Payments']] = relationship('Payments', remote_side=[corrects_payment_id], back_populates='corrects_payment')
    users: Mapped['Users'] = relationship('Users', back_populates='payments')
    renewals: Mapped['Renewals'] = relationship('Renewals', back_populates='payments')
    renewal_periods: Mapped['RenewalPeriods'] = relationship('RenewalPeriods', back_populates='payments')


class ServiceRenewals(Base):
    __tablename__ = 'service_renewals'
    __table_args__ = (
        CheckConstraint('amount >= 0::numeric', name='service_renewals_amount_check'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='service_renewals_currency_check'),
        CheckConstraint('period_end >= period_start', name='service_renewals_check'),
        CheckConstraint("status = ANY (ARRAY['current'::text, 'renewed'::text, 'cancelled'::text])", name='service_renewals_status_check'),
        CheckConstraint('tax_amount >= 0::numeric', name='service_renewals_tax_amount_check'),
        CheckConstraint('term_no >= 1', name='service_renewals_term_no_check'),
        ForeignKeyConstraint(['created_by'], ['users.id'], name='service_renewals_created_by_fkey'),
        ForeignKeyConstraint(['service_id', 'client_id', 'workspace_id'], ['client_services.id', 'client_services.client_id', 'client_services.workspace_id'], ondelete='CASCADE', name='service_renewals_service_id_client_id_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='service_renewals_pkey'),
        UniqueConstraint('id', 'service_id', 'client_id', 'workspace_id', name='service_renewals_id_service_id_client_id_workspace_id_key'),
        UniqueConstraint('id', 'workspace_id', name='service_renewals_id_workspace_id_key'),
        UniqueConstraint('service_id', 'term_no', name='service_renewals_service_id_term_no_key'),
        Index('idx_service_renewals_client', 'client_id'),
        Index('idx_service_renewals_ws_end', 'workspace_id', 'period_end', postgresql_where="(status = 'current'::text)"),
        Index('uq_service_one_current', 'service_id', postgresql_where="(status = 'current'::text)", unique=True),
        Index('uq_service_renewals_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    service_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    term_no: Mapped[int] = mapped_column(Integer, nullable=False)
    period_start: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    period_end: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    tax_amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False, server_default=text('0'))
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'current'::text"))
    created_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    total_amount: Mapped[Optional[decimal.Decimal]] = mapped_column(Numeric(14, 2), Computed('(amount + tax_amount)', persisted=True))
    renewed_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    users: Mapped['Users'] = relationship('Users', back_populates='service_renewals')
    client_services: Mapped['ClientServices'] = relationship('ClientServices', back_populates='service_renewals')
    client_notification_logs: Mapped[list['ClientNotificationLogs']] = relationship('ClientNotificationLogs', back_populates='service_renewals')
    notifications: Mapped[list['Notifications']] = relationship('Notifications', back_populates='service_renewal')
    renewal_payments: Mapped[list['RenewalPayments']] = relationship('RenewalPayments', back_populates='service_renewals')


class ClientNotificationLogs(Base):
    __tablename__ = 'client_notification_logs'
    __table_args__ = (
        CheckConstraint("audience = ANY (ARRAY['client'::text, 'internal'::text])", name='client_notification_logs_audience_check'),
        CheckConstraint("channel = 'email'::text", name='client_notification_logs_channel_check'),
        CheckConstraint("origin = ANY (ARRAY['schedule'::text, 'manual'::text])", name='client_notification_logs_origin_check'),
        CheckConstraint("status = ANY (ARRAY['pending'::text, 'processing'::text, 'sent'::text, 'failed'::text, 'cancelled'::text, 'skipped'::text])", name='client_notification_logs_status_check'),
        ForeignKeyConstraint(['client_id', 'workspace_id'], ['clients.id', 'clients.workspace_id'], ondelete='CASCADE', name='client_notification_logs_client_id_workspace_id_fkey'),
        ForeignKeyConstraint(['recipient_user_id'], ['users.id'], ondelete='SET NULL', name='client_notification_logs_recipient_user_id_fkey'),
        ForeignKeyConstraint(['service_renewal_id', 'workspace_id'], ['service_renewals.id', 'service_renewals.workspace_id'], ondelete='CASCADE', name='client_notification_logs_service_renewal_id_workspace_id_fkey'),
        ForeignKeyConstraint(['triggered_by'], ['users.id'], ondelete='SET NULL', name='client_notification_logs_triggered_by_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='client_notification_logs_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='client_notification_logs_pkey'),
        UniqueConstraint('dedupe_key', name='client_notification_logs_dedupe_key_key'),
        Index('idx_cnl_client', 'client_id', 'created_at'),
        Index('idx_cnl_processing', 'locked_at', postgresql_where="(status = 'processing'::text)"),
        Index('idx_cnl_queue', 'next_attempt_at', postgresql_where="(status = 'pending'::text)"),
        Index('idx_cnl_term', 'service_renewal_id', postgresql_where="(status = 'pending'::text)"),
        Index('idx_cnl_ws', 'workspace_id', 'created_at'),
        Index('uq_client_notification_logs_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    audience: Mapped[str] = mapped_column(Text, nullable=False)
    channel: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'email'::text"))
    template: Mapped[str] = mapped_column(Text, nullable=False)
    recipient_email: Mapped[str] = mapped_column(CITEXT, nullable=False)
    subject: Mapped[str] = mapped_column(Text, nullable=False)
    body_text: Mapped[str] = mapped_column(Text, nullable=False)
    dedupe_key: Mapped[str] = mapped_column(Text, nullable=False)
    origin: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'schedule'::text"))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'pending'::text"))
    scheduled_for: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('0'))
    next_attempt_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    service_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    service_renewal_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    days_before: Mapped[Optional[int]] = mapped_column(Integer)
    recipient_user_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    triggered_by: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    locked_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    provider_response: Mapped[Optional[object]] = mapped_column(JSONB)
    last_error: Mapped[Optional[str]] = mapped_column(Text)
    sent_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))

    clients: Mapped['Clients'] = relationship('Clients', back_populates='client_notification_logs')
    recipient_user: Mapped[Optional['Users']] = relationship('Users', foreign_keys=[recipient_user_id], back_populates='client_notification_logs_recipient_user')
    service_renewals: Mapped[Optional['ServiceRenewals']] = relationship('ServiceRenewals', back_populates='client_notification_logs')
    users: Mapped[Optional['Users']] = relationship('Users', foreign_keys=[triggered_by], back_populates='client_notification_logs_triggered_by')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='client_notification_logs')


class Notifications(Base):
    __tablename__ = 'notifications'
    __table_args__ = (
        CheckConstraint("channel = ANY (ARRAY['email'::text, 'push'::text, 'in_app'::text])", name='notifications_channel_check'),
        CheckConstraint("kind = ANY (ARRAY['reminder'::text, 'completion'::text, 'test'::text, 'client_reminder'::text])", name='notifications_kind_check'),
        CheckConstraint("status = ANY (ARRAY['pending'::text, 'processing'::text, 'sent'::text, 'failed'::text, 'cancelled'::text, 'skipped'::text])", name='notifications_status_check'),
        ForeignKeyConstraint(['renewal_id', 'workspace_id'], ['renewals.id', 'renewals.workspace_id'], ondelete='CASCADE', name='notifications_renewal_id_workspace_id_fkey'),
        ForeignKeyConstraint(['service_renewal_id'], ['service_renewals.id'], ondelete='CASCADE', name='notifications_service_renewal_id_fkey'),
        ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE', name='notifications_user_id_fkey'),
        ForeignKeyConstraint(['workspace_id'], ['workspaces.id'], ondelete='CASCADE', name='notifications_workspace_id_fkey'),
        PrimaryKeyConstraint('id', name='notifications_pkey'),
        UniqueConstraint('dedupe_key', name='notifications_dedupe_key_key'),
        Index('idx_notif_period', 'renewal_period_id', postgresql_where="(status = 'pending'::text)"),
        Index('idx_notif_processing', 'locked_at', postgresql_where="(status = 'processing'::text)"),
        Index('idx_notif_queue', 'next_attempt_at', postgresql_where="(status = 'pending'::text)"),
        Index('idx_notif_service_renewal', 'service_renewal_id', postgresql_where='(service_renewal_id IS NOT NULL)'),
        Index('idx_notif_status_created', 'status', 'created_at'),
        Index('idx_notif_user', 'user_id', 'created_at'),
        Index('uq_notifications_seq', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    channel: Mapped[str] = mapped_column(Text, nullable=False)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    dedupe_key: Mapped[str] = mapped_column(Text, nullable=False)
    scheduled_for: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'pending'::text"))
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text('0'))
    next_attempt_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    renewal_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    renewal_period_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)
    link: Mapped[Optional[str]] = mapped_column(Text)
    locked_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    provider_response: Mapped[Optional[object]] = mapped_column(JSONB)
    last_error: Mapped[Optional[str]] = mapped_column(Text)
    sent_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    read_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(True))
    service_renewal_id: Mapped[Optional[uuid.UUID]] = mapped_column(Uuid)

    renewals: Mapped[Optional['Renewals']] = relationship('Renewals', back_populates='notifications')
    service_renewal: Mapped[Optional['ServiceRenewals']] = relationship('ServiceRenewals', back_populates='notifications')
    user: Mapped['Users'] = relationship('Users', back_populates='notifications')
    workspace: Mapped['Workspaces'] = relationship('Workspaces', back_populates='notifications')


class RenewalPayments(Base):
    __tablename__ = 'renewal_payments'
    __table_args__ = (
        CheckConstraint('amount >= 0::numeric', name='renewal_payments_amount_check'),
        CheckConstraint("currency ~ '^[A-Z]{3}$'::text", name='renewal_payments_currency_check'),
        CheckConstraint("method = ANY (ARRAY['bank_transfer'::text, 'upi'::text, 'cash'::text, 'cheque'::text, 'other'::text])", name='renewal_payments_method_check'),
        CheckConstraint("status = ANY (ARRAY['pending'::text, 'paid'::text, 'partially_paid'::text, 'failed'::text, 'refunded'::text])", name='renewal_payments_status_check'),
        ForeignKeyConstraint(['recorded_by'], ['users.id'], name='renewal_payments_recorded_by_fkey'),
        ForeignKeyConstraint(['service_renewal_id', 'service_id', 'client_id', 'workspace_id'], ['service_renewals.id', 'service_renewals.service_id', 'service_renewals.client_id', 'service_renewals.workspace_id'], ondelete='CASCADE', name='renewal_payments_service_renewal_id_service_id_client_id_w_fkey'),
        PrimaryKeyConstraint('id', name='renewal_payments_pkey'),
        Index('idx_renewal_payments_client', 'client_id'),
        Index('idx_renewal_payments_term', 'service_renewal_id'),
        Index('idx_renewal_payments_ws_date', 'workspace_id', 'payment_date'),
        Index('uq_renewal_payments_seq', 'workspace_id', 'seq_no', unique=True)
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, server_default=text('gen_random_uuid()'))
    workspace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    client_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    service_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    service_renewal_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    payment_date: Mapped[datetime.date] = mapped_column(Date, nullable=False)
    amount: Mapped[decimal.Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    currency: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    method: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, server_default=text("'paid'::text"))
    recorded_by: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    updated_at: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False, server_default=text('now()'))
    seq_no: Mapped[int] = mapped_column(BigInteger, nullable=False)
    transaction_ref: Mapped[Optional[str]] = mapped_column(Text)
    invoice_number: Mapped[Optional[str]] = mapped_column(Text)
    notes: Mapped[Optional[str]] = mapped_column(Text)

    users: Mapped['Users'] = relationship('Users', back_populates='renewal_payments')
    service_renewals: Mapped['ServiceRenewals'] = relationship('ServiceRenewals', back_populates='renewal_payments')
