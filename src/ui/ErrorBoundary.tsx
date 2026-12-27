import { Component, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Button } from './primitives';
import { color, font, text } from './theme';

type Props = { title: string; children: ReactNode };

/** Keeps a crash in one part of the screen from taking down the whole workspace. */
export default class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <View style={styles.box}>
        <Text style={styles.title}>{this.props.title}</Text>
        <Text style={text.small}>{this.state.error.message}</Text>
        <Button label="Попробовать снова" onPress={() => this.setState({ error: null })} style={styles.button} />
      </View>
    );
  }
}

const styles = StyleSheet.create({
  box: { paddingVertical: 32, gap: 8, alignItems: 'flex-start' },
  title: { fontFamily: font.semibold, fontSize: 15, color: color.text },
  button: { marginTop: 8 },
});
